import { db } from '../config/firebase.js';
import { ApiError } from './errorHandler.js';

export async function adminRateLimit(request, _response, next) {
  try {
    const uid = request.authenticatedUser.uid;
    const reference = db.collection('adminRateLimits').doc(uid);
    const now = Date.now();
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(reference);
      const windowStartedAt = snapshot.get('windowStartedAt') ?? 0;
      const count = snapshot.get('count') ?? 0;
      if (now - windowStartedAt >= 60_000) {
        transaction.set(reference, { windowStartedAt: now, count: 1 });
        return;
      }
      if (count >= 120) throw new ApiError(429, 'Too many administrator requests. Try again shortly.');
      transaction.update(reference, { count: count + 1 });
    });
    next();
  } catch (error) {
    next(error);
  }
}
