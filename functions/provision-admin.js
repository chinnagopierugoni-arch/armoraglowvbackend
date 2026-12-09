import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const [projectId, uid] = process.argv.slice(2);
if (projectId !== 'aromaglowv-d2670' || !uid || process.argv.length !== 4 || process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error('Usage: node backend/functions/provision-admin.js aromaglowv-d2670 <existing-firebase-auth-uid>');
}

initializeApp({ projectId });
const auth = getAuth();
const user = await auth.getUser(uid);
const allowed = process.env.AUTHORIZED_ADMIN_EMAIL?.trim().toLowerCase();
const allowedUid = process.env.AUTHORIZED_ADMIN_UID?.trim();
if (!allowed || !allowedUid || user.uid !== allowedUid || user.email?.trim().toLowerCase() !== allowed ||
    !user.emailVerified || user.disabled) {
  throw new Error('The account must be active, email-verified, and match AUTHORIZED_ADMIN_EMAIL and AUTHORIZED_ADMIN_UID.');
}
await auth.setCustomUserClaims(uid, { ...user.customClaims, admin: true });
if ((await auth.getUser(uid)).customClaims?.admin !== true) throw new Error('Administrator claim could not be verified.');
console.log('Administrator claim verified. Sign in again to refresh the account token.');
