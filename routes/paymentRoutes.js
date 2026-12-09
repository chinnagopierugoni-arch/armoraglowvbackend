import { Router } from 'express';
import { db } from '../config/firebase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { getCashfreeConfig, handleCashfreeWebhook } from '../services/cashfree.js';

const router = Router();

router.post('/cashfree/webhook', async (request, response, next) => {
  try {
    if (!Buffer.isBuffer(request.body)) throw new ApiError(400, 'Expected a raw Cashfree webhook body.');
    await handleCashfreeWebhook(db, getCashfreeConfig(), request.headers, request.body);
    response.status(200).json({ success: true });
  } catch (error) {
    next(error);
  }
});

export default router;
