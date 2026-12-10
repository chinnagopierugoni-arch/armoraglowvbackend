import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { FieldValue } from '../functions/shared/firebaseAdmin.js';
import { db } from '../config/firebase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { deleteCloudinaryImage, uploadCloudinaryImage } from '../services/cloudinary.js';
import { storeRealtimeHub } from '../services/storeRealtimeSync.js';
import { removeOrQueueImage } from './mediaCleanup.js';
import { transformUploadedImage } from '../utils/imageValidation.js';
import { saveAdminProduct } from '../functions/admin.js';

const MAX_FIRESTORE_IMAGE_BYTES = 450 * 1024;

async function fitWebpForFirestore(buffer) {
  if (buffer.length <= MAX_FIRESTORE_IMAGE_BYTES) return buffer;
  for (const [size, quality] of [[1200, 78], [960, 72], [720, 66], [560, 60]]) {
    const shrunk = await sharp(buffer)
      .resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer();
    if (shrunk.length <= MAX_FIRESTORE_IMAGE_BYTES) return shrunk;
  }
  throw new ApiError(400, 'Choose a smaller product image (under 450 KB after compression).');
}

function resolvePublicApiOrigin(request) {
  const configured = process.env.PUBLIC_API_URL?.trim().replace(/\/+$/, '');
  if (configured?.startsWith('https://')) return configured;
  const host = request.get('host');
  if (host && (request.protocol === 'https' || request.get('x-forwarded-proto') === 'https')) {
    return `https://${host}`;
  }
  return null;
}

function productInput(request) {
  const payload = request.body?.payload;
  if (typeof payload !== 'string') return request.body ?? {};
  try {
    const parsed = JSON.parse(payload);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new ApiError(400, 'Product data must be a valid JSON object.');
  }
}

function domainRequest(request, data) {
  const identity = request.authenticatedUser;
  return { auth: { uid: identity.uid, token: identity.token }, data };
}

export async function saveProductWithImage(request, response, next) {
  let uploaded;
  let saveCommitted = false;
  try {
    const input = productInput(request);
    if (input.id !== undefined && (typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.id))) {
      throw new ApiError(400, 'Check the product ID.');
    }
    const current = input.id ? await db.collection('products').doc(input.id).get() : null;
    const previousPublicId = current?.get('imagePublicId') ?? null;

    let data = input;
    if (request.file) {
      const buffer = await transformUploadedImage(request.file, {
        maxBytes: 5 * 1024 * 1024,
        maxDimension: 4096,
      });
      if (process.env.CLOUDINARY_URL?.trim()) {
        uploaded = await uploadCloudinaryImage(buffer, {
          publicId: `aromaglow/products/${randomUUID()}`,
        });
        data = { ...input, imageUrl: uploaded.secure_url, imagePublicId: uploaded.public_id };
      } else {
        const publicBase = resolvePublicApiOrigin(request);
        if (!publicBase) {
          throw new ApiError(
            503,
            'Configure CLOUDINARY_URL or HTTPS PUBLIC_API_URL to save product images.',
            { expose: true },
          );
        }
        const compactBuffer = await fitWebpForFirestore(buffer);
        const mediaId = randomUUID();
        await db.collection('productMedia').doc(mediaId).set({
          contentType: 'image/webp',
          base64: compactBuffer.toString('base64'),
          createdAt: FieldValue.serverTimestamp(),
          uid: request.authenticatedUser.uid,
        });
        data = {
          ...input,
          imageUrl: `${publicBase}/api/products/media/${mediaId}`,
          imagePublicId: null,
        };
      }
    }

    const saved = await saveAdminProduct(db, domainRequest(request, data));
    saveCommitted = true;
    storeRealtimeHub.notifyCatalogChanged(db);
    storeRealtimeHub.notifyNotificationsChanged({ productId: saved.id });
    const nextPublicId = data.imagePublicId ?? null;
    const imageCleanupPending = previousPublicId && previousPublicId !== nextPublicId
      ? await removeOrQueueImage(db, previousPublicId, 'upload', 'product-image-replaced')
      : false;
    if (previousPublicId && previousPublicId !== nextPublicId) {
      try {
        await db.collection('adminAudit').add({
          uid: request.authenticatedUser.uid,
          action: imageCleanupPending ? 'product.image_cleanup_queued' : 'product.image_deleted',
          productId: saved.id,
          publicId: previousPublicId,
          createdAt: FieldValue.serverTimestamp(),
        });
      } catch (auditError) {
        console.error('Product image cleanup audit could not be saved:', auditError?.code ?? auditError?.name);
      }
    }
    response.json({ success: true, data: { ...saved, imageCleanupPending } });
  } catch (error) {
    if (uploaded?.public_id && !saveCommitted) {
      const cleanupPending = await removeOrQueueImage(
        db, uploaded.public_id, 'upload', 'product-save-failed',
      );
      if (cleanupPending) {
        console.error('A newly uploaded product image is queued for cleanup after a failed product save.');
      }
    }
    next(error);
  }
}

export async function deleteUnreferencedProductImage(request, response, next) {
  try {
    const publicId = request.body?.publicId;
    if (typeof publicId !== 'string' || !/^aromaglow\/products\/[a-f0-9-]{36}$/.test(publicId)) {
      throw new ApiError(400, 'Invalid product image reference.');
    }
    const reference = await db.collection('products').where('imagePublicId', '==', publicId).limit(1).get();
    if (!reference.empty) throw new ApiError(409, 'This image is still attached to a product.');
    const cleanupPending = await removeOrQueueImage(db, publicId, 'upload', 'admin-requested-cleanup');
    await db.collection('adminAudit').add({
      uid: request.authenticatedUser.uid,
      action: cleanupPending ? 'product.image_cleanup_queued' : 'product.image_deleted',
      publicId,
      createdAt: FieldValue.serverTimestamp(),
    });
    response.json({ success: true, data: { cleanupPending } });
  } catch (error) {
    next(error);
  }
}

export async function retryMediaCleanup(_request, response, next) {
  try {
    const pending = await db.collection('mediaCleanup').where('status', '==', 'pending').limit(50).get();
    let completed = 0;
    let failed = 0;
    for (const entry of pending.docs) {
      try {
        await deleteCloudinaryImage(entry.get('publicId'), entry.get('type'));
        await entry.ref.delete();
        completed++;
      } catch (error) {
        failed++;
        await entry.ref.update({
          attempts: FieldValue.increment(1),
          lastAttemptAt: FieldValue.serverTimestamp(),
        });
        console.error('Cloudinary cleanup retry failed:', error?.statusCode ?? error?.name ?? 'unknown error');
      }
    }
    response.json({ success: true, data: { completed, failed } });
  } catch (error) {
    next(error);
  }
}
