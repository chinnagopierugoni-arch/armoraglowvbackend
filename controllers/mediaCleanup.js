import { FieldValue } from '../functions/shared/firebaseAdmin.js';
import { deleteCloudinaryImage } from '../services/cloudinary.js';

export async function removeOrQueueImage(db, publicId, type, reason) {
  if (!publicId) return false;
  try {
    await deleteCloudinaryImage(publicId, type);
    return false;
  } catch (error) {
    try {
      await db.collection('mediaCleanup').add({
        publicId,
        type,
        reason,
        status: 'pending',
        createdAt: FieldValue.serverTimestamp(),
      });
      return true;
    } catch (queueError) {
      console.error('Cloudinary cleanup failed and could not be queued:', {
        cleanupError: error?.statusCode ?? error?.name,
        queueError: queueError?.code ?? queueError?.name,
      });
      return true;
    }
  }
}
