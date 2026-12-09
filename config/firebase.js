import {
  applicationDefault, cert, getApps, getFirestore, initializeApp,
} from '../functions/shared/firebaseAdmin.js';

const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT;
if (!projectId) {
  throw new Error('FIREBASE_PROJECT_ID must be configured before starting the API.');
}

function firebaseCredential() {
  const encoded = process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64?.trim();
  if (!encoded) return applicationDefault();

  try {
    const serviceAccount = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (serviceAccount.project_id !== projectId) {
      throw new Error('Service account project does not match FIREBASE_PROJECT_ID.');
    }
    return cert(serviceAccount);
  } catch (error) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 must contain valid service-account JSON for this project.', {
      cause: error,
    });
  }
}

export const app = getApps().find(existingApp => existingApp.name === '[DEFAULT]') ??
  initializeApp({
    ...((process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST)
      ? {}
      : { credential: firebaseCredential() }),
    projectId,
  });

export const db = getFirestore(app);
