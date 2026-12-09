import { DomainError } from './shared/domainError.js';
import { authorizedAdminConfig } from './shared/adminConfig.js';

export function requireCustomer(request) {
  if (!request.auth?.uid) throw new DomainError('unauthenticated', 'Sign in to continue.');
  return request.auth.uid;
}

export function requireAdministrator(request) {
  const uid = requireCustomer(request);
  const allowed = process.env.AUTHORIZED_ADMIN_EMAIL?.trim().toLowerCase();
  const allowedUid = process.env.AUTHORIZED_ADMIN_UID?.trim();
  const expected = authorizedAdminConfig();
  const { admin, email, email_verified: verified } = request.auth.token;
  if (!expected.uid || !expected.email || allowed !== expected.email || allowedUid !== expected.uid ||
      uid !== expected.uid || admin !== true || verified !== true ||
      email?.trim().toLowerCase() !== expected.email) {
    throw new DomainError('permission-denied', 'Administrator access is required.');
  }
  return uid;
}
