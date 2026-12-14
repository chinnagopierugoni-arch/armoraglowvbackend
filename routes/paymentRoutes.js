import { Router } from 'express';
import { db } from '../config/firebase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { getCashfreeConfig, handleCashfreeWebhook } from '../services/cashfree.js';
import { storeRealtimeHub } from '../services/storeRealtimeSync.js';

const router = Router();

router.post('/cashfree/webhook', async (request, response, next) => {
  try {
    if (!Buffer.isBuffer(request.body)) throw new ApiError(400, 'Expected a raw Cashfree webhook body.');
    const outcome = await handleCashfreeWebhook(db, getCashfreeConfig(), request.headers, request.body);
    if (outcome?.customerId) {
      storeRealtimeHub.notifyOrdersChanged({ orderNumber: outcome.orderNumber });
      storeRealtimeHub.notifyCustomerOrdersChanged(outcome.customerId, {
        orderNumber: outcome.orderNumber,
      });
      storeRealtimeHub.notifyCatalogChanged(db);
      storeRealtimeHub.notifyNotificationsChanged({ orderNumber: outcome.orderNumber });
    }
    response.status(200).json({ success: true });
  } catch (error) {
    next(error);
  }
});

export default router;
