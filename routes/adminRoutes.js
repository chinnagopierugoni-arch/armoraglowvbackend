import { Router } from 'express';
import {
  deleteUnreferencedProductImage,
  retryMediaCleanup,
  saveProductWithImage,
} from '../controllers/adminMediaController.js';
import { runAdminOperation, verifyAdminSession } from '../controllers/adminController.js';
import { requireAuthenticatedUser, requireSuperAdmin } from '../middleware/auth.js';
import { adminRateLimit } from '../middleware/adminRateLimit.js';
import { receiveImage } from '../utils/imageUploadMiddleware.js';

const router = Router();

router.use(requireAuthenticatedUser(), requireSuperAdmin, adminRateLimit);
router.get('/session', verifyAdminSession);
router.post('/saveAdminProduct', receiveImage(), saveProductWithImage);
router.post('/product-images', receiveImage(), saveProductWithImage);
router.delete('/product-images', deleteUnreferencedProductImage);
router.post('/media-cleanup/retry', retryMediaCleanup);
router.post('/:operation', runAdminOperation);

export default router;
