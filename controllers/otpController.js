import { createHash } from 'node:crypto';
import { db } from '../config/firebase.js';
import { FieldValue, getAuth } from '../functions/shared/firebaseAdmin.js';
import { ApiError } from '../middleware/errorHandler.js';
import { requireObjectBody } from '../utils/validation.js';
import { defaultOtpAuthService } from '../services/apitxtOtp.js';
import {
  accountKeyFor,
  defaultSyncHub,
  issueSyncToken,
  verifySyncBearer,
} from '../services/realtimeSync.js';

export function createOtpHandlers(
  otpService = defaultOtpAuthService,
  syncHub = defaultSyncHub,
) {
  async function sendOtp(request, response, next) {
    try {
      const body = requireObjectBody(request.body);
      const data = await otpService.sendOtp(body);
      response.status(200).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  }

  async function verifyOtp(request, response, next) {
    try {
      const body = requireObjectBody(request.body);
      const result = otpService.verifyOtp(body);
      const { profile } = result;

      let customToken = null;
      const key = accountKeyFor(profile);
      if (key) {
        try {
          const syncSnap = await db.collection('accountSyncStates').doc(key).get();
          if (syncSnap.exists) {
            syncHub.seedState(key, syncSnap.data());
          }
        } catch {
          // Non-fatal when Firebase Admin credentials aren't configured.
        }
        syncHub.updateState(key, { profile });
      }
      if (profile.email) {
        try {
          const customerId = createHash('sha256').update(profile.email).digest('hex');
          const customerRef = db.collection('customers').doc(customerId);
          const customerPayload = {
            name: profile.name,
            ...(profile.age !== null ? { age: profile.age } : {}),
            email: profile.email,
            phone: profile.phone,
            phoneVerified: true,
            updatedAt: FieldValue.serverTimestamp(),
          };
          await db.runTransaction(async transaction => {
            const existing = await transaction.get(customerRef);
            transaction.set(
              customerRef,
              existing.exists
                ? customerPayload
                : { ...customerPayload, createdAt: FieldValue.serverTimestamp() },
              { merge: true },
            );
          });

          const auth = getAuth();
          let firebaseUser;
          try {
            firebaseUser = await auth.getUserByEmail(profile.email);
            await auth.updateUser(firebaseUser.uid, {
              ...(profile.name ? { displayName: profile.name } : {}),
            });
          } catch (err) {
            if (err?.code === 'auth/user-not-found') {
              firebaseUser = await auth.createUser({
                email: profile.email,
                ...(profile.name ? { displayName: profile.name } : {}),
                phoneNumber: profile.phone,
              });
            } else {
              throw err;
            }
          }

          if (firebaseUser?.uid) {
            await db.collection('profiles').doc(firebaseUser.uid).set(
              {
                name: profile.name,
                ...(profile.age !== null ? { age: profile.age } : {}),
                email: profile.email,
                phone: profile.phone,
                phoneVerified: true,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
            customToken = await auth.createCustomToken(firebaseUser.uid);
          }
        } catch (err) {
          // Allow OTP verification to succeed when running locally without Firebase Admin credentials.
          if (process.env.NODE_ENV !== 'test') {
            console.warn('OTP Firebase sync skipped:', err?.message ?? err);
          }
        }
      }

      const syncToken = issueSyncToken(profile);

      response.status(200).json({
        success: true,
        data: {
          verified: true,
          profile,
          ...(customToken ? { customToken } : {}),
          ...(syncToken ? { syncToken } : {}),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async function getSyncedState(request, response, next) {
    try {
      const identity = verifySyncBearer(request.get('Authorization'));
      try {
        const snap = await db.collection('accountSyncStates').doc(identity.accountKey).get();
        if (snap.exists) {
          syncHub.seedState(identity.accountKey, snap.data());
        }
      } catch {
        // Fallback to in-memory hub when running without Firestore Admin creds.
      }
      const state = syncHub.getState(identity.accountKey);
      response.json({ success: true, data: state });
    } catch (error) {
      next(error);
    }
  }

  async function pushSyncedState(request, response, next) {
    try {
      const identity = verifySyncBearer(request.get('Authorization'));
      const body = requireObjectBody(request.body);
      const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 64) : '';
      const patch = {};
      if (body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)) {
        patch.profile = {
          ...(typeof body.profile.name === 'string' ? { name: body.profile.name.trim().slice(0, 120) } : {}),
          ...(Number.isInteger(body.profile.age) ? { age: body.profile.age } : {}),
          email: identity.email || body.profile.email || '',
          phone: identity.phone || body.profile.phone || '',
          phoneVerified: true,
        };
      }
      if (body.quiz && typeof body.quiz === 'object' && !Array.isArray(body.quiz)) {
        patch.quiz = body.quiz;
      }
      if (Array.isArray(body.routineCompleted)) {
        patch.routineCompleted = body.routineCompleted;
        patch.replaceRoutine = body.replaceRoutine === true;
      }
      if (Array.isArray(body.reports)) {
        patch.reports = body.reports;
      }
      if (Array.isArray(body.deletedReportIds)) {
        patch.deletedReportIds = body.deletedReportIds;
      }
      if (Array.isArray(body.addresses)) {
        patch.addresses = body.addresses;
      }
      if (Array.isArray(body.deletedAddressIds)) {
        patch.deletedAddressIds = body.deletedAddressIds;
      }
      if (Array.isArray(body.orders)) {
        patch.orders = body.orders;
      }
      if (Array.isArray(body.progressEntries)) {
        patch.progressEntries = body.progressEntries;
      }
      if (body.profilePhotoBase64 === null) {
        patch.profilePhotoBase64 = null;
      } else if (
        typeof body.profilePhotoBase64 === 'string' &&
        body.profilePhotoBase64.trim().length > 0 &&
        body.profilePhotoBase64.length <= 180000
      ) {
        patch.profilePhotoBase64 = body.profilePhotoBase64.trim();
      }

      const updated = syncHub.updateState(identity.accountKey, patch, { clientId });
      try {
        await db.collection('accountSyncStates').doc(identity.accountKey).set(updated, { merge: true });
        if (patch.profile && identity.email) {
          await db.collection('customers').doc(identity.accountKey).set(
            {
              ...patch.profile,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
      } catch {
        // Non-fatal when running without Firebase Admin credentials.
      }
      response.json({ success: true, data: updated });
    } catch (error) {
      next(error);
    }
  }

  function streamAccountSync(request, response, next) {
    let identity;
    try {
      identity = verifySyncBearer(request.get('Authorization'));
    } catch (error) {
      next(error);
      return;
    }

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

    writeEvent('snapshot', syncHub.getState(identity.accountKey));
    const unsubscribe = syncHub.subscribe(identity.accountKey, state => {
      writeEvent('sync', state);
    });
    const ping = setInterval(() => {
      response.write(': ping\n\n');
    }, 25_000);

    request.on('close', () => {
      clearInterval(ping);
      unsubscribe();
      response.end();
    });
  }

  return { sendOtp, verifyOtp, getSyncedState, pushSyncedState, streamAccountSync };
}

export const { sendOtp, verifyOtp, getSyncedState, pushSyncedState, streamAccountSync } =
  createOtpHandlers();

