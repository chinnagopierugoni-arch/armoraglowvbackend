import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import sharp from 'sharp';

let spawned = [];
let writes = 0;
let uploads = 0;
const childFixture = Symbol.for('aroma.cnn.test.spawn');
const uploadFixture = Symbol.for('aroma.cnn.test.upload');
globalThis[childFixture] = (command, args, options) => {
  spawned.push({ command, args, options });
  return Object.assign(new EventEmitter(), { exitCode: null, kill() {} });
};
globalThis[uploadFixture] = () => { uploads++; throw new Error('Unexpected upload'); };
const hooks = registerHooks({
  resolve(specifier, context, next) {
    let source;
    if (specifier === 'node:child_process' && context.parentURL?.endsWith('/services/cnnInference.js')) {
      source = `export const spawn = globalThis[Symbol.for('aroma.cnn.test.spawn')];`;
    }
    if (specifier === '../services/cloudinary.js' && context.parentURL?.endsWith('/controllers/skinReportController.js')) {
      source = `export const uploadCloudinaryImage = globalThis[Symbol.for('aroma.cnn.test.upload')];
        export function authenticatedCloudinaryUrl() { throw new Error('Unexpected storage request'); }`;
    }
    return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(specifier, context);
  },
});

Object.assign(process.env, {
  NODE_ENV: 'test', FIREBASE_PROJECT_ID: 'demo-aromaglow-cnn',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:1', FIRESTORE_EMULATOR_HOST: '127.0.0.1:1',
  FIREBASE_SERVICE_ACCOUNT_JSON_BASE64: '', CLOUDINARY_URL: '',
  FRONTEND_URL: 'http://localhost:5173',
});
const { analyzeImageWithCnn } = await import('../services/cnnInference.js');
const { auth } = await import('../config/firebaseAuth.js');
const { db } = await import('../config/firebase.js');
const { default: app } = await import('../app.js');
hooks.deregister();

const predictions = {
  acne: { classId: 1, label: 'Mild acne estimate' },
  skinTone: { classId: 2, label: 'Medium' },
  genderEstimate: { classId: 0, label: 'Male' },
  ageEstimateYears: 28.5, portraitScore: 4.2, faceQualityScore: 3.8,
  facialAttributes: ['Arched eyebrows', 'Big nose'],
};
const bytes = Buffer.from('synthetic fixture');
const valid = () => Response.json({ predictions });
function external(url = 'http://127.0.0.1:5075', token = 'synthetic-token') {
  process.env.CNN_INFERENCE_URL = url;
  if (token === '') delete process.env.CNN_INFERENCE_TOKEN;
  else process.env.CNN_INFERENCE_TOKEN = token;
  spawned = [];
}

test('unset URL starts the existing embedded worker and uses its ephemeral token', async t => {
  delete process.env.CNN_INFERENCE_URL;
  process.env.CNN_INFERENCE_TOKEN = 'unused-external-token';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, opts });
    return valid();
  });
  assert.deepEqual(await analyzeImageWithCnn(bytes), predictions);
  assert.equal(spawned.length, 1);
  const token = spawned[0].options.env.CNN_INFERENCE_TOKEN;
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.deepEqual(calls.map(call => call.url), ['http://127.0.0.1:5075/health', 'http://127.0.0.1:5075/predict']);
  assert.ok(calls.every(call => call.opts.headers.Authorization === 'Bearer ' + token));
});

test('external mode posts raw bytes with configured bearer and never starts Python', async t => {
  external();
  const fetch = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'http://127.0.0.1:5075/predict');
    assert.equal(opts.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(opts.headers['Content-Type'], 'application/octet-stream');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.body, bytes);
    return valid();
  });
  assert.deepEqual(await analyzeImageWithCnn(bytes), predictions);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(spawned.length, 0);
});

test('external network and timeout failures never fall back to an embedded worker', async t => {
  external();
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new DOMException('Fixture timeout', 'TimeoutError'); });
  await assert.rejects(analyzeImageWithCnn(bytes), { statusCode: 503 });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(spawned.length, 0);
});

test('external URL and token configuration fail closed before any request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', valid);
  for (const url of ['invalid', 'file:///worker', 'http://example.test', 'https://user:pass@example.test',
    'https://example.test/path', 'https://example.test/?secret=fixture', 'https://example.test/#part']) {
    external(url);
    await assert.rejects(analyzeImageWithCnn(bytes), { statusCode: 503 });
  }
  external();
  process.env.NODE_ENV = 'production';
  try { await assert.rejects(analyzeImageWithCnn(bytes), { statusCode: 503 }); }
  finally { process.env.NODE_ENV = 'test'; }
  external('https://example.test', '');
  await assert.rejects(analyzeImageWithCnn(bytes), { statusCode: 503 });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(spawned.length, 0);
});

test('loopback development may omit bearer, and nullable age remains accepted', async t => {
  external('http://localhost:5075', '');
  const output = { ...predictions, ageEstimateYears: null, facialAttributes: [] };
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    assert.equal(opts.headers.Authorization, undefined);
    return Response.json({ predictions: output });
  });
  assert.deepEqual(await analyzeImageWithCnn(bytes), output);
});

test('invalid arrays, missing fields, nonfinite values and malformed labels return 502', async t => {
  external();
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  for (const payload of [[], null, {}, { ...predictions, acne: null }, { ...predictions, acne: { classId: 1, label: 'Wrong' } },
    { ...predictions, ageEstimateYears: '28' }, { ...predictions, portraitScore: null },
    { ...predictions, faceQualityScore: '3.8' }, { ...predictions, facialAttributes: [null] }]) {
    response = Response.json({ predictions: payload });
    await assert.rejects(analyzeImageWithCnn(bytes), { statusCode: 502 });
  }
  response = new Response(JSON.stringify({ predictions }).replace('"portraitScore":4.2', '"portraitScore":1e999'));
  await assert.rejects(analyzeImageWithCnn(bytes), { statusCode: 502 });
});

test('route rejects malformed predictions before Cloudinary upload or Firestore access', async t => {
  external();
  t.mock.method(auth, 'verifyIdToken', async () => ({ uid: 'local-test-user' }));
  t.mock.method(db, 'collection', () => { writes++; throw new Error('Unexpected persistence'); });
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, opts) => String(url).endsWith('/predict')
    ? Response.json({ predictions: [] }) : originalFetch(url, opts));
  t.mock.method(console, 'error', () => {});
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#abcdef' } }).png().toBuffer();
    const body = new FormData();
    body.append('image', new Blob([image], { type: 'image/png' }), 'fixture.png');
    body.append('metadata', JSON.stringify({ consent: true, adultConsent: true }));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/customers/me/skin-reports`, {
      method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body,
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { success: false, error: 'Internal server error.' });
    assert.equal(uploads, 0);
    assert.equal(writes, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

function hosted(t, environment = 'production') {
  const keys = ['VERCEL_ENV', 'VERCEL_OIDC_TOKEN', 'GCP_PROJECT_NUMBER', 'GCP_WORKLOAD_IDENTITY_POOL_ID',
    'GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID', 'GCP_SERVICE_ACCOUNT_EMAIL'];
  const original = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (original[index] === undefined) delete process.env[key];
    else process.env[key] = original[index];
  }));
  keys.forEach(key => delete process.env[key]);
  process.env.VERCEL_ENV = environment;
  process.env.VERCEL_OIDC_TOKEN = 'synthetic-build-environment';
  external('https://cnn-fixture.a.run.app', 'synthetic-app-credential');
}

test('production sends separate authorization headers only to configured Cloud Run', async t => {
  hosted(t);
  let status = 200;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://cnn-fixture.a.run.app/predict');
    assert.equal(opts.headers.Authorization, 'Bearer synthetic-app-credential');
    assert.equal(opts.headers['X-Serverless-Authorization'], 'Bearer synthetic.google.credential');
    assert.equal(opts.redirect, 'error');
    return status === 200 ? valid() : new Response('synthetic upstream error', { status });
  });
  const provide = async audience => {
    assert.equal(audience, 'https://cnn-fixture.a.run.app');
    return 'synthetic.google.credential';
  };
  assert.deepEqual(await analyzeImageWithCnn(bytes, provide), predictions);
  status = 403;
  await assert.rejects(analyzeImageWithCnn(bytes, provide), { code: 'CLOUD_RUN_AUTH_DENIED' });
  await assert.rejects(analyzeImageWithCnn(bytes, async () => undefined), { code: 'GCP_IAM_INVALID_RESPONSE' });
  external('https://other.example.test');
  await assert.rejects(analyzeImageWithCnn(bytes, provide), { code: 'CLOUD_RUN_AUDIENCE_INVALID' });
  delete process.env.CNN_INFERENCE_URL;
  await assert.rejects(analyzeImageWithCnn(bytes, provide), { code: 'CLOUD_RUN_AUTH_CONFIG_INVALID' });
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(spawned.length, 0);
});

test('preview never calls the production credential provider, CNN, or Python', async t => {
  hosted(t, 'preview');
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected fetch'));
  await assert.rejects(analyzeImageWithCnn(bytes, () => assert.fail('Unexpected credential request')),
    { code: 'VERCEL_ENV_NOT_PRODUCTION' });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(spawned.length, 0);
});

test('route fails closed without identity or after Google failure and logs only sanitized errors', async t => {
  hosted(t);
  t.mock.method(auth, 'verifyIdToken', async () => ({ uid: 'oidc-test-user' }));
  t.mock.method(db, 'collection', () => { writes++; throw new Error('Unexpected persistence'); });
  const originalFetch = globalThis.fetch;
  const log = t.mock.method(console, 'error', () => {});
  const outbound = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (url.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
    outbound.push(url);
    if (url === 'https://sts.googleapis.com/v1/token') {
      return Response.json({ access_token: 'synthetic-sts-secret', token_type: 'Bearer' });
    }
    if (url.startsWith('https://iamcredentials.googleapis.com/')) {
      throw new Error('synthetic-private-google-error');
    }
    assert.fail('Unexpected inference request');
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#abcdef' } }).png().toBuffer();
    const source = 'eyJhbGciOiJSUzI1NiJ9.' +
      Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url') +
      '.synthetic-oidc-signature';
    async function submit(includeOidc) {
      const body = new FormData();
      body.append('image', new Blob([image], { type: 'image/png' }), 'fixture.png');
      body.append('metadata', JSON.stringify({ consent: true, adultConsent: true }));
      const response = await originalFetch(`http://127.0.0.1:${server.address().port}/api/customers/me/skin-reports`, {
        method: 'POST', body, headers: {
          Authorization: 'Bearer local-fixture',
          ...(includeOidc ? { 'x-vercel-oidc-token': source } : {}),
        },
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { success: false, error: 'AI analysis is temporarily unavailable. Try again later.' });
    }
    await submit(false);
    assert.equal(outbound.length, 0);
    Object.assign(process.env, {
      GCP_PROJECT_NUMBER: '123456789012', GCP_WORKLOAD_IDENTITY_POOL_ID: 'fixture-pool',
      GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'fixture-provider',
      GCP_SERVICE_ACCOUNT_EMAIL: 'fixture-caller@fixture-project.iam.gserviceaccount.com',
    });
    await submit(true);
    assert.equal(outbound.length, 2);
    assert.equal(uploads, 0);
    assert.equal(writes, 0);
    assert.equal(spawned.length, 0);
    assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args[1].code),
      ['VERCEL_OIDC_MISSING', 'GCP_IAM_UNAVAILABLE']);
    assert.doesNotMatch(log.mock.calls.flatMap(({ arguments: args }) =>
      args.map(value => value?.stack ?? String(value))).join(' '),
    /synthetic-oidc-signature|synthetic-sts-secret|synthetic-app-credential|synthetic-private-google-error/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('forwards non-face 422 error message safely from inference server', async t => {
  external();
  t.mock.method(globalThis, 'fetch', async () => new Response(
    JSON.stringify({ faceDetected: false, error: 'It is not a face. No human face was detected in the photo.' }),
    { status: 422, headers: { 'Content-Type': 'application/json' } },
  ));
  await assert.rejects(
    analyzeImageWithCnn(bytes),
    err => err.statusCode === 422 && err.expose === true && /not a face/i.test(err.message),
  );
});
