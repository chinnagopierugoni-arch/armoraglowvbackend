import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  getSyncedState,
  issueFirebaseToken,
  pushSyncedState,
  sendOtp,
  streamAccountSync,
  verifyOtp,
} from '../controllers/otpController.js';

const router = Router();

const otpRequestLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler(_request, response) {
    response.status(429).json({
      success: false,
      error: 'Too many OTP requests. Please wait a few minutes and try again.',
    });
  },
});

router.post('/request-otp', otpRequestLimit, sendOtp);
router.post('/send-otp', otpRequestLimit, sendOtp);
router.post('/verify-otp', otpRequestLimit, verifyOtp);
router.post('/firebase-token', issueFirebaseToken);
router.get('/sync', getSyncedState);
router.post('/sync', pushSyncedState);
router.get('/stream', streamAccountSync);

export default router;
