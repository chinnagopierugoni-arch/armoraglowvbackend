
import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../config/firebase.js';
import { storeRealtimeHub } from '../services/storeRealtimeSync.js';


const router = Router();

function validSecret(request) {
  const expected = process.env.SHIPROCKET_WEBHOOK_SECRET;
  const received = request.get('x-api-key') ?? '';

  if (!expected || !received) return false;

  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(received);

  return expectedBuffer.length === receivedBuffer.length &&
    timingSafeEqual(expectedBuffer, receivedBuffer);
}

router.get('/test', (request, response) => {
  if (!validSecret(request)) {
    response.status(401).json({
      success: false,
      error: 'Unauthorized webhook.',
    });
    return;
  }

  response.status(200).json({
    success: true,
    message: 'AromaGlowV webhook authentication successful.',
  });
});
router.post('/shipment-status', async (request, response, next) => {
  try {
    if (!validSecret(request)) {
      response.status(401).json({ success: false, error: 'Unauthorized webhook.' });
      return;
    }

    const awb = String(request.body?.awb ?? '').trim();
    const status = String(
      request.body?.current_status ?? request.body?.shipment_status ?? ''
    ).trim();

    if (!/^[0-9]{6,20}$/.test(awb) || !status || status.length > 100) {
      response.status(400).json({
        success: false,
        error: 'Invalid shipment tracking payload.',
      });
      return;
    }

    const matches = await db.collection('orders')
      .where('tracking.shiprocket.awbCode', '==', awb)
      .limit(2)
      .get();

    if (matches.size !== 1) {
      response.status(200).json({
        success: true,
        received: true,
        matched: false,
      });
      return;
    }

    const orderRef = matches.docs[0].ref;

    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(orderRef);

      if (!snapshot.exists) return;

      const existingTracking = snapshot.get('tracking') ?? {};
      const existingShiprocket = existingTracking.shiprocket ?? {};

      transaction.update(orderRef, {
        tracking: {
          ...existingTracking,
          shiprocket: {
            ...existingShiprocket,
            awbCode: awb,
            currentStatus: status,
            lastUpdatedAt: new Date().toISOString(),
            trackingUrl: request.body?.track_url ?? existingShiprocket.trackingUrl ?? null,
          },
        },
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    const matchedCid = matches.docs[0].get('customerId');
    storeRealtimeHub.notifyOrdersChanged({ orderId: orderRef.id });
    if (matchedCid) {
      storeRealtimeHub.notifyCustomerOrdersChanged(matchedCid, { orderId: orderRef.id });
    }

    response.status(200).json({
      success: true,
      received: true,
      matched: true,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
