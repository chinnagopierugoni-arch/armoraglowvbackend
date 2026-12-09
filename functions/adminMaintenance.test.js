import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const email = 'synthetic-admin@example.test';
const uid = 'synthetic-admin-uid';
const privateMarker = 'synthetic-provider-diagnostic';
const authFixture = Symbol.for('aromaglow.adminMaintenance.authFixture');
const scripts = ['assign-admin-claim.js', 'verify-admin-email.js'];
let invocation = 0;

async function exercise(t, script, { overrides = {}, account = {}, lookupError = false } = {}, verify) {
  const settings = {
    EXPECTED_SUPER_ADMIN_EMAIL: '  SYNTHETIC-ADMIN@example.test  ',
    EXPECTED_SUPER_ADMIN_UID: uid,
    AUTHORIZED_ADMIN_EMAIL: email,
    AUTHORIZED_ADMIN_UID: uid,
    FIREBASE_AUTH_EMULATOR_HOST: undefined,
    GCLOUD_PROJECT: undefined,
    GOOGLE_CLOUD_PROJECT: undefined,
    FIREBASE_CONFIG: undefined,
    ...overrides,
  };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  const user = { email, uid, emailVerified: true, disabled: false, customClaims: { retained: true }, ...account };
  const calls = [];
  const logs = [];
  const log = t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  const read = (operation, value) => {
    calls.push([operation, value]);
    if (lookupError) throw new Error(`${privateMarker} ${email} ${uid}`);
    return { ...user };
  };
  const auth = {
    async getUser(value) { return read('getUser', value); },
    async getUserByEmail(value) { return read('getUserByEmail', value); },
    async setCustomUserClaims(value, claims) {
      calls.push(['setCustomUserClaims', value, claims]);
      user.customClaims = claims;
    },
    async updateUser(value, changes) {
      calls.push(['updateUser', value, changes]);
      Object.assign(user, changes);
    },
  };
  globalThis[authFixture] = {
    initializeApp(options) { calls.push(['initializeApp', options]); return {}; },
    getAuth() { return auth; },
  };
  const mockModule = source => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'firebase-admin/app') {
        return mockModule("export const initializeApp = (...args) => globalThis[Symbol.for('aromaglow.adminMaintenance.authFixture')].initializeApp(...args);");
      }
      if (specifier === 'firebase-admin/auth') {
        return mockModule("export const getAuth = () => globalThis[Symbol.for('aromaglow.adminMaintenance.authFixture')].getAuth();");
      }
      return next(specifier, context);
    },
  });
  try {
    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const result = import(`./${script}?fixture=${++invocation}`);
    await verify(result, calls, logs);
    assert.ok(logs.every(line => ![email, uid, privateMarker].some(value => line.includes(value))));
  } finally {
    hooks.deregister();
    delete globalThis[authFixture];
    log.mock.restore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

for (const script of scripts) {
  test(`${script} rejects missing or invalid configuration and wrong projects before Firebase initialization`, async t => {
    for (const overrides of [
      { EXPECTED_SUPER_ADMIN_EMAIL: undefined },
      { EXPECTED_SUPER_ADMIN_UID: undefined },
      { EXPECTED_SUPER_ADMIN_EMAIL: 'not-an-email' },
      { AUTHORIZED_ADMIN_EMAIL: 'different@example.test' },
      { AUTHORIZED_ADMIN_UID: 'different-uid' },
      { GCLOUD_PROJECT: 'demo-other' },
      { GOOGLE_CLOUD_PROJECT: 'demo-other' },
      { FIREBASE_CONFIG: '{"projectId":"demo-other"}' },
      { FIREBASE_CONFIG: '{}' },
      { FIREBASE_CONFIG: 'malformed-fixture' },
      { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' },
    ]) {
      await exercise(t, script, { overrides }, async (result, calls, logs) => {
        await assert.rejects(result, /Set EXPECTED_SUPER_ADMIN|Refusing to run|Refusing to update/);
        assert.deepEqual(calls, []);
        assert.deepEqual(logs, []);
      });
    }
  });

  test(`${script} rejects a mismatched identity or disabled account without a write`, async t => {
    for (const account of [{ email: 'different@example.test' }, { uid: 'different-uid' }, { disabled: true }]) {
      await exercise(t, script, { account }, async (result, calls, logs) => {
        await assert.rejects(result, /Refusing to update/);
        assert.equal(calls.length, 2);
        assert.ok(calls[1][0].startsWith('getUser'));
        assert.deepEqual(logs, []);
      });
    }
  });

  test(`${script} sanitizes Firebase lookup errors and does not write`, async t => {
    await exercise(t, script, { lookupError: true }, async (result, calls) => {
      await assert.rejects(result, { message: 'Firebase Auth could not read the expected account.' });
      assert.equal(calls.length, 2);
    });
  });
}

test('claim assignment requires verification, then merges claims and logs status only', async t => {
  await exercise(t, scripts[0], { account: { emailVerified: false } }, async (result, calls) => {
    await assert.rejects(result, /verified and enabled/);
    assert.equal(calls.length, 2);
  });
  await exercise(t, scripts[0], {}, async (result, calls, logs) => {
    await result;
    assert.deepEqual(calls.slice(1), [
      ['getUserByEmail', email],
      ['setCustomUserClaims', uid, { retained: true, admin: true }],
      ['getUserByEmail', email],
    ]);
    assert.deepEqual(logs, ['Administrator claim assigned and verified.']);
  });
});

test('email verification writes only when needed and logs status only', async t => {
  for (const emailVerified of [false, true]) {
    await exercise(t, scripts[1], { account: { emailVerified } }, async (result, calls, logs) => {
      await result;
      assert.deepEqual(calls.slice(1), [
        ['getUser', uid],
        ...(emailVerified ? [] : [['updateUser', uid, { emailVerified: true }]]),
        ['getUser', uid],
      ]);
      assert.deepEqual(logs, ['Administrator email verification confirmed.']);
    });
  }
});
