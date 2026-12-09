import { randomUUID } from 'node:crypto';
import { FieldValue } from '../functions/shared/firebaseAdmin.js';
import { db } from '../config/firebase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { authenticatedCloudinaryUrl, uploadCloudinaryImage } from '../services/cloudinary.js';
import { removeOrQueueImage } from './mediaCleanup.js';
import { transformUploadedImage } from '../utils/imageValidation.js';

const imageCollection = db.collection('profilePhotos');

export async function uploadProfilePhoto(request, response, next) {
  let uploaded;
  try {
    const uid = request.authenticatedUser.uid;
    const buffer = await transformUploadedImage(request.file, {
      maxBytes: 3 * 1024 * 1024,
      maxDimension: 4096,
      avatar: true,
    });
    uploaded = await uploadCloudinaryImage(buffer, {
      publicId: `aromaglow/profiles/${uid}/${randomUUID()}`,
      type: 'authenticated',
    });
    const reference = imageCollection.doc(uid);
    const previous = await reference.get();
    await reference.set({
      publicId: uploaded.public_id,
      updatedAt: FieldValue.serverTimestamp(),
    });
    const previousPublicId = previous.get('publicId');
    const imageCleanupPending = previousPublicId
      ? await removeOrQueueImage(db, previousPublicId, 'authenticated', 'profile-photo-replaced')
      : false;
    response.json({ success: true, data: { imageCleanupPending } });
  } catch (error) {
    if (uploaded?.public_id) {
      const cleanupPending = await removeOrQueueImage(
        db, uploaded.public_id, 'authenticated', 'profile-photo-save-failed',
      );
      if (cleanupPending) {
        console.error('A newly uploaded profile image is queued for cleanup after a failed profile save.');
      }
    }
    next(error);
  }
}

export async function getProfilePhoto(request, response, next) {
  try {
    const snapshot = await imageCollection.doc(request.authenticatedUser.uid).get();
    const publicId = snapshot.get('publicId');
    if (typeof publicId !== 'string' || !publicId.startsWith(`aromaglow/profiles/${request.authenticatedUser.uid}/`)) {
      throw new ApiError(404, 'Profile photo not found.');
    }
    const image = await fetch(authenticatedCloudinaryUrl(publicId));
    if (!image.ok) throw new ApiError(502, 'The profile photo could not be loaded.');
    const bytes = Buffer.from(await image.arrayBuffer());
    response.set({
      'Cache-Control': 'private, no-store',
      'Content-Type': 'image/webp',
      'X-Content-Type-Options': 'nosniff',
    });
    response.send(bytes);
  } catch (error) {
    next(error);
  }
}

export async function deleteProfilePhoto(request, response, next) {
  try {
    const reference = imageCollection.doc(request.authenticatedUser.uid);
    const snapshot = await reference.get();
    if (!snapshot.exists) {
      response.status(204).end();
      return;
    }
    const publicId = snapshot.get('publicId');
    if (typeof publicId !== 'string' || !publicId.startsWith(`aromaglow/profiles/${request.authenticatedUser.uid}/`)) {
      throw new ApiError(409, 'The saved profile photo reference is invalid.');
    }
    const cleanupPending = await removeOrQueueImage(db, publicId, 'authenticated', 'profile-photo-deleted');
    await reference.delete();
    response.json({ success: true, data: { cleanupPending } });
  } catch (error) {
    next(error);
  }
}
