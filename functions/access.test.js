import assert from 'node:assert/strict';
import test from 'node:test';
import { requireAdministrator } from './access.js';

const uid = 'synthetic-admin-uid';
const email = 'synthetic-admin@example.test';

process.env.AUTHORIZED_ADMIN_EMAIL = email;
process.env.EXPECTED_SUPER_ADMIN_EMAIL = '  SYNTHETIC-ADMIN@example.test  ';
process.env.EXPECTED_SUPER_ADMIN_UID = uid;
process.env.AUTHORIZED_ADMIN_UID = uid;
delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
delete process.env.FIRESTORE_EMULATOR_HOST;

const validRequest = {
  auth: {
    uid,
    token: { admin: true, email, email_verified: true },
  },
};

test('allows the verified administrator matching the configured UID and email', () => {
  assert.equal(requireAdministrator(validRequest), uid);
});

test('denies an admin-claimed account with a different authenticated UID', () => {
  assert.throws(
    () => requireAdministrator({ ...validRequest, auth: { ...validRequest.auth, uid: 'another-user' } }),
    { code: 'permission-denied' },
  );
});

test('denies an unverified or non-admin account', () => {
  assert.throws(
    () => requireAdministrator({
      ...validRequest, auth: { ...validRequest.auth, token: { ...validRequest.auth.token, email_verified: false } },
    }),
    { code: 'permission-denied' },
  );
  assert.throws(
    () => requireAdministrator({
      ...validRequest, auth: { ...validRequest.auth, token: { ...validRequest.auth.token, admin: false } },
    }),
    { code: 'permission-denied' },
  );
});

test('denies access when the administrator UID allowlist is missing', () => {
  const allowedUid = process.env.AUTHORIZED_ADMIN_UID;
  delete process.env.AUTHORIZED_ADMIN_UID;
  try {
    assert.throws(() => requireAdministrator(validRequest), { code: 'permission-denied' });
  } finally {
    process.env.AUTHORIZED_ADMIN_UID = allowedUid;
  }
});

test('requires the independent production pin and allowlist to match', () => {
  for (const [key, value] of [
    ['EXPECTED_SUPER_ADMIN_EMAIL', undefined],
    ['EXPECTED_SUPER_ADMIN_UID', undefined],
    ['AUTHORIZED_ADMIN_EMAIL', undefined],
    ['EXPECTED_SUPER_ADMIN_EMAIL', 'different@example.test'],
    ['EXPECTED_SUPER_ADMIN_UID', 'another-uid'],
    ['AUTHORIZED_ADMIN_EMAIL', 'different@example.test'],
    ['AUTHORIZED_ADMIN_UID', 'another-uid'],
  ]) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    try {
      assert.throws(() => requireAdministrator(validRequest), { code: 'permission-denied' });
    } finally {
      process.env[key] = previous;
    }
  }
});

test('emulator authorization continues to use the emulator allowlist', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousEmail = process.env.EXPECTED_SUPER_ADMIN_EMAIL;
  process.env.NODE_ENV = 'test';
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  process.env.EXPECTED_SUPER_ADMIN_EMAIL = 'different@example.test';
  try {
    assert.equal(requireAdministrator(validRequest), uid);
    process.env.NODE_ENV = 'production';
    assert.throws(() => requireAdministrator(validRequest), { code: 'permission-denied' });
  } finally {
    delete process.env.FIREBASE_AUTH_EMULATOR_HOST;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    process.env.EXPECTED_SUPER_ADMIN_EMAIL = previousEmail;
  }
});
