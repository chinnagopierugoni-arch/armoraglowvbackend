import { Router } from 'express';
import {
  deleteUnreferencedProductImage,
  retryMediaCleanup,
  saveProductWithImage,
} from '../controllers/adminMediaController.js';
import { runAdminOperation, verifyAdminSession } from '../controllers/adminController.js';
import { db } from '../config/firebase.js';
import { requireAuthenticatedUser, requireSuperAdmin } from '../middleware/auth.js';
import { adminRateLimit } from '../middleware/adminRateLimit.js';
import {
  issueAdminStreamTicket,
  storeRealtimeHub,
  verifyAdminStreamTicket,
} from '../services/storeRealtimeSync.js';
import { receiveImage } from '../utils/imageUploadMiddleware.js';

const router = Router();

router.get('/stream', (request, response, next) => {
  try {
    verifyAdminStreamTicket(request.query?.ticket);
  } catch (error) {
    next(error);
    return;
  }

  storeRealtimeHub.startWatchers(db);
  response.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders?.();

  const writeEvent = (event, payload) => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  writeEvent('connected', { ok: true, updatedAtMs: Date.now() });
  const unsubscribe = storeRealtimeHub.subscribeAdmin(payload => {
    writeEvent('update', payload);
  });
  const ping = setInterval(() => {
    response.write(': ping\n\n');
  }, 25_000);

  request.on('close', () => {
    clearInterval(ping);
    unsubscribe();
    response.end();
  });
});

router.use(requireAuthenticatedUser(), requireSuperAdmin, adminRateLimit);
router.post('/stream-ticket', (request, response) => {
  const data = issueAdminStreamTicket(request.authenticatedUser.uid);
  response.json({ success: true, data });
});
router.get('/session', verifyAdminSession);
router.post('/saveAdminProduct', receiveImage(), saveProductWithImage);
router.post('/product-images', receiveImage(), saveProductWithImage);
router.delete('/product-images', deleteUnreferencedProductImage);
router.post('/media-cleanup/retry', retryMediaCleanup);
router.post('/:operation', runAdminOperation);

export default router;
