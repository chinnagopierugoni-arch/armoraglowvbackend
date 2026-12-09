import assert from 'node:assert/strict';
import test from 'node:test';
import {
  requireAuthenticatedUser,
  requireSuperAdmin,
} from '../middleware/auth.js';

const uid = 'synthetic-admin-uid';
const email = 'synthetic-admin@example.test';
process.env.AUTHORIZED_ADMIN_UID = uid;
process.env.AUTHORIZED_ADMIN_EMAIL = email;
process.env.EXPECTED_SUPER_ADMIN_EMAIL = '  SYNTHETIC-ADMIN@example.test  ';
process.env.EXPECTED_SUPER_ADMIN_UID = uid;
delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
delete process.env.FIRESTORE_EMULATOR_HOST;

function invoke(middleware, request) {
  return new Promise(resolve => middleware(request, {}, error => resolve(error ?? null)));
}

test('requires a bearer token and verifies it with revocation checking', async () => {
  let verifyArguments;
  const middleware = requireAuthenticatedUser({
    async verifyIdToken(...args) {
      verifyArguments = args;
      return { uid, email, email_verified: true, admin: true };
    },
  });
  const missing = await invoke(middleware, { get: () => '' });
  assert.equal(missing.statusCode, 401);

  const request = { get: () => 'Bearer signed-id-token' };
  assert.equal(await invoke(middleware, request), null);
  assert.deepEqual(verifyArguments, ['signed-id-token', true]);
  assert.equal(request.authenticatedUser.uid, uid);
  assert.equal(request.authenticatedUser.token.admin, true);
});

test('rejects invalid and revoked Firebase ID tokens', async () => {
  const middleware = requireAuthenticatedUser({
    async verifyIdToken() {
      const error = new Error('Rejected token');
      error.code = 'auth/id-token-revoked';
      throw error;
    },
  });
  const error = await invoke(middleware, { get: () => 'Bearer revoked-token' });
  assert.equal(error.statusCode, 401);
});

test('requires the exact allowlisted UID, email, verified state, and admin claim', async () => {
  const request = {
    authenticatedUser: {
      uid,
      token: { uid, email, email_verified: true, admin: true },
    },
    body: { uid: 'attacker', email: 'attacker@example.test', admin: true },
  };
  assert.equal(await invoke(requireSuperAdmin, request), null);

  for (const token of [
    { uid: 'another-user', email, email_verified: true, admin: true },
    { uid, email: 'another@example.test', email_verified: true, admin: true },
    { uid, email, email_verified: false, admin: true },
    { uid, email, email_verified: true, admin: false },
  ]) {
    const error = await invoke(requireSuperAdmin, { authenticatedUser: { uid: token.uid, token } });
    assert.equal(error.statusCode, 403);
  }
});

test('fails closed when the server allowlist is missing', async () => {
  const configuredUid = process.env.AUTHORIZED_ADMIN_UID;
  delete process.env.AUTHORIZED_ADMIN_UID;
  try {
    const error = await invoke(requireSuperAdmin, {
      authenticatedUser: { uid, token: { uid, email, email_verified: true, admin: true } },
    });
    assert.equal(error.statusCode, 503);
  } finally {
    process.env.AUTHORIZED_ADMIN_UID = configuredUid;
  }
});

test('fails closed for missing expected identity and mismatched production allowlist', async () => {
  for (const [key, value, status] of [
    ['EXPECTED_SUPER_ADMIN_EMAIL', undefined, 403],
    ['EXPECTED_SUPER_ADMIN_UID', undefined, 403],
    ['AUTHORIZED_ADMIN_EMAIL', undefined, 503],
    ['EXPECTED_SUPER_ADMIN_EMAIL', 'different@example.test', 403],
    ['EXPECTED_SUPER_ADMIN_UID', 'another-uid', 403],
    ['AUTHORIZED_ADMIN_EMAIL', 'different@example.test', 403],
    ['AUTHORIZED_ADMIN_UID', 'another-uid', 403],
  ]) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    try {
      const error = await invoke(requireSuperAdmin, {
        authenticatedUser: { uid, token: { uid, email, email_verified: true, admin: true } },
      });
      assert.equal(error.statusCode, status, key);
    } finally {
      process.env[key] = previous;
    }
  }
});
