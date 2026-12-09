import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { expectedSuperAdminConfig } from './shared/adminConfig.js';

const projectId = 'aromaglowv-d2670';

const { email: expectedEmail, uid: uid } = expectedSuperAdminConfig();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(expectedEmail ?? '') || !uid || uid.length > 128) {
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
const configuredAdminUid = process.env.AUTHORIZED_ADMIN_UID?.trim();
if ((configuredAdminEmail && configuredAdminEmail !== expectedEmail) ||
    (configuredAdminUid && configuredAdminUid !== uid)) {
  throw new Error('Refusing to run: the administrator allowlist targets another account.');
}

let auth;
try {
  auth = getAuth(initializeApp({ projectId }));
} catch {
  throw new Error('Firebase Auth could not be initialized.');
}
const user = await auth.getUser(uid).catch(() => {
  throw new Error('Firebase Auth could not read the expected account.');
});

if (user.uid !== uid || user.email?.trim().toLowerCase() !== expectedEmail) {
  throw new Error('Refusing to update: the UID does not belong to the expected email address.');
}
if (user.disabled) {
  throw new Error('Refusing to update a disabled account.');
}

if (!user.emailVerified) {
  await auth.updateUser(uid, { emailVerified: true }).catch(() => {
    throw new Error('Firebase Auth could not update email verification.');
  });
}

const updatedUser = await auth.getUser(uid).catch(() => {
  throw new Error('Firebase Auth could not read the expected account.');
});
if (updatedUser.uid !== uid ||
    updatedUser.email?.trim().toLowerCase() !== expectedEmail ||
    updatedUser.emailVerified !== true || updatedUser.disabled) {
  throw new Error('Email verification status could not be confirmed after the update.');
}

console.log('Administrator email verification confirmed.');
