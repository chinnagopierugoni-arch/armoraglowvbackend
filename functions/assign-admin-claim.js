import { isDeepStrictEqual } from 'node:util';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { expectedSuperAdminConfig } from './shared/adminConfig.js';

const projectId = 'aromaglowv-d2670';

const { email: expectedEmail, uid: expectedUid } = expectedSuperAdminConfig();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(expectedEmail ?? '') || !expectedUid || expectedUid.length > 128) {
  throw new Error('Set EXPECTED_SUPER_ADMIN_EMAIL and EXPECTED_SUPER_ADMIN_UID before running this script.');
}

if (process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error('Refusing to update a Firebase Auth emulator user.');
}

for (const variable of ['GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT']) {
  if (process.env[variable] && process.env[variable] !== projectId) {
    throw new Error(`Refusing to run: ${variable} does not match ${projectId}.`);
  }
}

let configuredProject;
if (process.env.FIREBASE_CONFIG) {
  try {
    configuredProject = JSON.parse(process.env.FIREBASE_CONFIG).projectId;
  } catch {
    throw new Error('Refusing to run: FIREBASE_CONFIG is invalid.');
  }
  if (!configuredProject) {
    throw new Error('Refusing to run: FIREBASE_CONFIG has no project ID.');
  }
}
if (configuredProject && configuredProject !== projectId) {
  throw new Error('Refusing to run: FIREBASE_CONFIG targets another project.');
}

const configuredAdminEmail = process.env.AUTHORIZED_ADMIN_EMAIL?.trim().toLowerCase();
if (configuredAdminEmail && configuredAdminEmail !== expectedEmail) {
  throw new Error('Refusing to run: AUTHORIZED_ADMIN_EMAIL targets another account.');
}
const configuredAdminUid = process.env.AUTHORIZED_ADMIN_UID?.trim();
if (configuredAdminUid && configuredAdminUid !== expectedUid) {
  throw new Error('Refusing to run: AUTHORIZED_ADMIN_UID targets another account.');
}

let auth;
try {
  auth = getAuth(initializeApp({ projectId }));
} catch {
  throw new Error('Firebase Auth could not be initialized.');
}
const user = await auth.getUserByEmail(expectedEmail).catch(() => {
  throw new Error('Firebase Auth could not read the expected account.');
});

if (user.uid !== expectedUid || user.email?.trim().toLowerCase() !== expectedEmail) {
  throw new Error('Refusing to update: the email lookup does not match the specified UID and email.');
}
if (!user.emailVerified || user.disabled) {
  throw new Error('Refusing to update: the account must be verified and enabled.');
}

const expectedClaims = { ...(user.customClaims ?? {}), admin: true };
await auth.setCustomUserClaims(user.uid, expectedClaims).catch(() => {
  throw new Error('Firebase Auth could not assign the administrator claim.');
});

const updatedUser = await auth.getUserByEmail(expectedEmail).catch(() => {
  throw new Error('Firebase Auth could not read the expected account.');
});
if (updatedUser.uid !== expectedUid ||
    updatedUser.email?.trim().toLowerCase() !== expectedEmail ||
    !updatedUser.emailVerified || updatedUser.disabled ||
    !isDeepStrictEqual(updatedUser.customClaims ?? {}, expectedClaims)) {
  throw new Error('The updated account identity or custom claims could not be verified.');
}

console.log('Administrator claim assigned and verified.');
