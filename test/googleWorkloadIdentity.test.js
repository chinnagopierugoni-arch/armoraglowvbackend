import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGoogleIdTokenProvider, readVercelOidcToken } from '../services/googleWorkloadIdentity.js';

const env = {
  VERCEL_ENV: 'production',
  GCP_PROJECT_NUMBER: '123456789012',
  GCP_WORKLOAD_IDENTITY_POOL_ID: 'fixture-pool',
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'fixture-provider',
  GCP_SERVICE_ACCOUNT_EMAIL: 'fixture-caller@fixture-project.iam.gserviceaccount.com',
};
const audience = 'https://fixture-service.a.run.app';
const stsUrl = 'https://sts.googleapis.com/v1/token';
const iamUrl = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${env.GCP_SERVICE_ACCOUNT_EMAIL}:generateIdToken`;
const jwt = claims => 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture';
const source = jwt({ exp: 1200 });
const id = jwt({ exp: 1100, aud: audience, email: env.GCP_SERVICE_ACCOUNT_EMAIL });
const stsResponse = () => Response.json({ access_token: 'synthetic-sts-access', token_type: 'Bearer' });
const iamResponse = () => Response.json({ token: id });

test('Vercel header rejects missing, empty, malformed, duplicate, and merged values', () => {
  const request = (rawHeaders, value) => ({ rawHeaders, get: name => name === 'x-vercel-oidc-token' && value });
  assert.equal(readVercelOidcToken(request(['X-Vercel-OIDC-Token', source], source)), source);
  assert.throws(() => readVercelOidcToken(request([], source)), { code: 'VERCEL_OIDC_MISSING' });
  for (const value of ['', 'malformed', source + ', ' + source]) {
    assert.throws(() => readVercelOidcToken(request(['x-vercel-oidc-token', value], value)), { code: 'VERCEL_OIDC_INVALID' });
  }
  assert.throws(() => readVercelOidcToken(request(
    ['X-Vercel-OIDC-Token', source, 'x-vercel-oidc-token', source], source,
  )), { code: 'VERCEL_OIDC_INVALID' });
});

test('STS and IAM requests carry only their intended credentials and use separate audiences', async () => {
  const calls = [];
  const provide = createGoogleIdTokenProvider({ env, now: () => 1_000_000, fetch: async (url, init) => {
    calls.push({ url, init });
    return url === stsUrl ? stsResponse() : iamResponse();
  } });
  assert.equal(await provide(source, audience), id);
  assert.deepEqual(calls.map(call => call.url), [stsUrl, iamUrl]);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience: '//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/fixture-pool/providers/fixture-provider',
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
    subjectToken: source,
    subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
  });
  assert.equal(calls[1].init.headers.Authorization, 'Bearer synthetic-sts-access');
  assert.deepEqual(JSON.parse(calls[1].init.body), { audience, includeEmail: true });
  assert.ok(calls.every(({ init }) => init.method === 'POST' && init.redirect === 'error'));
  assert.equal(calls[0].init.signal, calls[1].init.signal);
});

for (const [stage, result, code] of [
  ['STS', () => new Response('private-fixture', { status: 403 }), 'DENIED'],
  ['STS', () => { throw new DOMException('private-fixture', 'TimeoutError'); }, 'TIMEOUT'],
  ['STS', () => Response.json({ access_token: 'fixture\ninvalid', token_type: 'Bearer' }), 'INVALID_RESPONSE'],
  ['STS', () => new Response('private-fixture', { status: 302 }), 'UPSTREAM_ERROR'],
  ['IAM', () => new Response('private-fixture', { status: 403 }), 'DENIED'],
  ['IAM', () => { throw new DOMException('private-fixture', 'TimeoutError'); }, 'TIMEOUT'],
  ['IAM', () => Response.json({ token: 'private-fixture' }), 'INVALID_RESPONSE'],
  ['IAM', () => Response.json({ token: jwt({ exp: 1100, aud: 'wrong', email: env.GCP_SERVICE_ACCOUNT_EMAIL }) }), 'INVALID_RESPONSE'],
]) {
  test(`${stage} ${code} fails closed with a sanitized error`, async () => {
    let calls = 0;
    const provide = createGoogleIdTokenProvider({ env, now: () => 1_000_000, fetch: async url => {
      calls++;
      return stage === 'IAM' && url === stsUrl ? stsResponse() : result();
    } });
    await assert.rejects(provide(source, audience), error => {
      assert.equal(error.code, `GCP_${stage}_${code}`);
      assert.equal(error.statusCode, 503);
      assert.doesNotMatch(String(error.stack), /private-fixture|synthetic-sts-access/);
      return true;
    });
    assert.equal(calls, stage === 'STS' ? 1 : 2);
  });
}

test('expired source, invalid config, preview and non-Cloud Run destinations never reach Google', async () => {
  const fetch = () => assert.fail('Unexpected outbound call');
  const provide = createGoogleIdTokenProvider({ env, now: () => 1_000_000, fetch });
  await assert.rejects(provide(jwt({ exp: 999 }), audience), { code: 'VERCEL_OIDC_EXPIRED' });
  await assert.rejects(provide('malformed', audience), { code: 'VERCEL_OIDC_INVALID' });
  await assert.rejects(provide(source, 'https://fixture.run.app.other.test'), { code: 'CLOUD_RUN_AUDIENCE_INVALID' });
  await assert.rejects(createGoogleIdTokenProvider({ env: { VERCEL_ENV: 'production' }, fetch })(source, audience),
    { code: 'GCP_FEDERATION_CONFIG_INVALID' });
  await assert.rejects(createGoogleIdTokenProvider({ env: { ...env, VERCEL_ENV: 'preview' }, fetch })(source, audience),
    { code: 'VERCEL_ENV_NOT_PRODUCTION' });
});

test('cache deduplicates refreshes, isolates source JWTs and honors both expiries', async () => {
  let now = 1_000_000;
  let stsCalls = 0;
  const shorterSource = jwt({ exp: 1080 });
  const provide = createGoogleIdTokenProvider({ env, now: () => now, fetch: async url => {
    if (url !== stsUrl) return iamResponse();
    stsCalls++;
    return stsResponse();
  } });
  assert.deepEqual(await Promise.all([provide(source, audience), provide(source, audience)]), [id, id]);
  assert.equal(stsCalls, 1);
  assert.equal(await provide(shorterSource, audience), id);
  assert.equal(stsCalls, 2);
  now = 1_049_000;
  await provide(shorterSource, audience);
  assert.equal(stsCalls, 2);
  now = 1_050_000;
  await provide(shorterSource, audience);
  assert.equal(stsCalls, 3);
  now = 1_070_000;
  await provide(source, audience);
  assert.equal(stsCalls, 4);
  now = 1_080_000;
  await assert.rejects(provide(shorterSource, audience), { code: 'VERCEL_OIDC_EXPIRED' });
  assert.equal(stsCalls, 4);
  now = 1_100_000;
  await assert.rejects(provide(source, audience), { code: 'GCP_IAM_INVALID_RESPONSE' });
});
