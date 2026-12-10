import { Router } from 'express';
import { db } from '../config/firebase.js';
import { listProductReviews, submitProductReview } from '../functions/shop.js';
import { optionalAuthenticatedUser, requireAuthenticatedUser } from '../middleware/auth.js';
import { storeRealtimeHub } from '../services/storeRealtimeSync.js';

const router = Router();

router.get('/:productId/reviews', optionalAuthenticatedUser(), async (request, response, next) => {
  try {
    const uid = request.authenticatedUser?.uid ?? null;
    const data = await listProductReviews(db, {
      productId: request.params.productId,
      uid,
    });
    response.set('Cache-Control', 'no-store');
    response.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

router.post('/:productId/reviews', requireAuthenticatedUser(), async (request, response, next) => {
  try {
    const data = await submitProductReview(db, {
      auth: {
        uid: request.authenticatedUser.uid,
        token: request.authenticatedUser.token,
      },
      data: {
        productId: request.params.productId,
        rating: request.body?.rating,
        comment: request.body?.comment,
      },
    });
    storeRealtimeHub.notifyCatalogChanged(db);
    response.status(201).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

export default router;
