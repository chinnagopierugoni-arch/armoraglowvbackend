import sharp from 'sharp';
import { ApiError } from '../middleware/errorHandler.js';

const allowedFormats = new Set(['jpeg', 'png', 'webp']);

export async function transformUploadedImage(file, { maxBytes, maxDimension, avatar = false }) {
  if (!file?.buffer?.length || file.buffer.length > maxBytes) {
    throw new ApiError(400, `Choose an image up to ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
  }

  let metadata;
  try {
    metadata = await sharp(file.buffer, { limitInputPixels: 16_777_216, failOn: 'error' }).metadata();
  } catch {
    throw new ApiError(400, 'The uploaded file is not a valid image.');
  }

  if (!allowedFormats.has(metadata.format) || !metadata.width || !metadata.height ||
      metadata.width > maxDimension || metadata.height > maxDimension) {
    throw new ApiError(400, `Use a JPEG, PNG, or WebP image no larger than ${maxDimension} by ${maxDimension} pixels.`);
  }

  try {
    const image = sharp(file.buffer, { limitInputPixels: 16_777_216, failOn: 'error' }).rotate();
    return await (avatar
      ? image.resize(512, 512, { fit: 'cover', position: 'attention' }).webp({ quality: 82 }).toBuffer()
      : image.resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 84 }).toBuffer());
  } catch {
    throw new ApiError(400, 'The uploaded image could not be processed.');
  }
}
