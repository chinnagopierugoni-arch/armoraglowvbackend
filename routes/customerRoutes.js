import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { createCustomer } from '../controllers/customerController.js';
import {
  deleteProfilePhoto,
  getProfilePhoto,
  uploadProfilePhoto,
} from '../controllers/customerMediaController.js';
import {
  createSkinReport,
  deleteSkinReport,
  getSkinReportImage,
  listSkinReports,
} from '../controllers/skinReportController.js';
import { createSkincareRecommendationHandler } from '../controllers/skincareAssistantController.js';
import { db } from '../config/firebase.js';
import { requireAuthenticatedUser } from '../middleware/auth.js';
import { receiveImage } from '../utils/imageUploadMiddleware.js';

const router = Router();
const skinAnalysisLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: true,
  legacyHeaders: false,
  handler(_request, response) {
    response.status(429).json({ success: false, error: 'You have reached the GlowScan limit. Try again later.' });
  },
});
const skincareAssistantLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/', createCustomer);
router.get('/me/photo', requireAuthenticatedUser(), getProfilePhoto);
router.post('/me/photo', requireAuthenticatedUser(), receiveImage(3 * 1024 * 1024), uploadProfilePhoto);
router.delete('/me/photo', requireAuthenticatedUser(), deleteProfilePhoto);
router.get('/me/skin-reports', requireAuthenticatedUser(), listSkinReports);
router.post('/me/skin-reports', requireAuthenticatedUser(), skinAnalysisLimit, receiveImage(3 * 1024 * 1024), createSkinReport);
router.get('/me/skin-reports/:reportId/image', requireAuthenticatedUser(), getSkinReportImage);
router.delete('/me/skin-reports/:reportId', requireAuthenticatedUser(), deleteSkinReport);
router.post(
  '/me/skincare-assistant/recommendations',
  requireAuthenticatedUser(),
  skincareAssistantLimit,
  createSkincareRecommendationHandler(db),
);

export default router;
