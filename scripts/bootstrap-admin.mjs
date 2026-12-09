import 'dotenv/config';
import { isDeepStrictEqual } from 'node:util';
import { auth } from '../config/firebaseAuth.js';
import { db } from '../config/firebase.js';
import { expectedSuperAdminConfig } from '../functions/shared/adminConfig.js';

if (process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error('Refusing to run against Firebase emulators.');
}

const { email: expectedEmail, uid: expectedUid } = expectedSuperAdminConfig();
const allowedEmail = process.env.AUTHORIZED_ADMIN_EMAIL?.trim().toLowerCase();
const allowedUid = process.env.AUTHORIZED_ADMIN_UID?.trim();

if (!expectedEmail || !expectedUid || !allowedEmail || !allowedUid) {
  throw new Error(
    'Set FIREBASE_SERVICE_ACCOUNT_JSON_BASE64, AUTHORIZED_ADMIN_UID, AUTHORIZED_ADMIN_EMAIL, EXPECTED_SUPER_ADMIN_UID, and EXPECTED_SUPER_ADMIN_EMAIL in backend/.env first.',
  );
}

if (allowedEmail !== expectedEmail || allowedUid !== expectedUid) {
  throw new Error('AUTHORIZED_ADMIN_* and EXPECTED_SUPER_ADMIN_* must match.');
}

const user = await auth.getUser(expectedUid);
if (user.uid !== expectedUid || user.email?.trim().toLowerCase() !== expectedEmail) {
  throw new Error('Firebase Auth user does not match configured UID and email.');
}
if (user.disabled) {
  throw new Error('Refusing to provision a disabled account.');
}
if (!user.emailVerified) {
  await auth.updateUser(expectedUid, { emailVerified: true });
}

const expectedClaims = { ...(user.customClaims ?? {}), admin: true };
if (!isDeepStrictEqual(user.customClaims ?? {}, expectedClaims)) {
  await auth.setCustomUserClaims(expectedUid, expectedClaims);
}

const refreshed = await auth.getUser(expectedUid);
if (!refreshed.emailVerified || refreshed.customClaims?.admin !== true) {
  throw new Error('Could not verify administrator claim after update.');
}

await db.collection('products').limit(1).get();
console.log('Live Firebase connection and administrator claim verified.');
