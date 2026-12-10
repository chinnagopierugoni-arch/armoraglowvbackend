import { getAuth } from '../functions/shared/firebaseAdmin.js';
import { ApiError } from './errorHandler.js';
import { authorizedAdminConfig } from '../functions/shared/adminConfig.js';

export function requireAuthenticatedUser(auth = getAuth()) {
  return async function authenticate(request, _response, next) {
    const authorization = request.get('authorization') ?? '';
    const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
    if (!match) {
      next(new ApiError(401, 'Sign in to continue.'));
      return;
    }

    try {
      const token = await auth.verifyIdToken(match[1], true);
      request.authenticatedUser = { uid: token.uid, token };
      next();
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('auth/')) {
        next(new ApiError(401, 'Your sign-in session is invalid or expired.'));
        return;
      }
      next(error);
    }
  };
}

export function optionalAuthenticatedUser(auth = getAuth()) {
  return async function optionalAuthenticate(request, _response, next) {
    const authorization = request.get('authorization') ?? '';
    const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
    if (!match) {
      next();
      return;
    }

    try {
      const token = await auth.verifyIdToken(match[1], true);
      request.authenticatedUser = { uid: token.uid, token };
    } catch {
      // Allow unauthenticated reads even if a stale client token was sent.
    }
    next();
  };
}

export function requireSuperAdmin(request, _response, next) {
  const allowedUid = process.env.AUTHORIZED_ADMIN_UID?.trim();
  const allowedEmail = process.env.AUTHORIZED_ADMIN_EMAIL?.trim().toLowerCase();
  const expected = authorizedAdminConfig();
  const authenticated = request.authenticatedUser;
  const token = authenticated?.token;

  if (!allowedUid || !allowedEmail) {
    next(new ApiError(503, 'Administrator access is not configured.'));
    return;
  }

  if (allowedUid !== expected.uid || allowedEmail !== expected.email ||
      authenticated?.uid !== expected.uid ||
      token?.email?.trim().toLowerCase() !== expected.email ||
      token?.email_verified !== true || token?.admin !== true) {
    next(new ApiError(403, 'Administrator access is required.'));
    return;
  }

  next();
}
