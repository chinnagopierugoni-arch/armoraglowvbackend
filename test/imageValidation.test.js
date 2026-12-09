import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { ApiError } from '../middleware/errorHandler.js';
import { transformUploadedImage } from '../utils/imageValidation.js';

async function sampleImage(width = 4, height = 4) {
  const buffer = await sharp({
    create: { width, height, channels: 3, background: { r: 220, g: 180, b: 140 } },
  }).png().toBuffer();
  return { buffer, size: buffer.length, mimetype: 'image/png' };
}

test('validates image bytes and normalizes accepted images to WebP', async () => {
  const buffer = await transformUploadedImage(await sampleImage(), {
    maxBytes: 5 * 1024 * 1024,
    maxDimension: 4096,
  });
  assert.equal((await sharp(buffer).metadata()).format, 'webp');
});

test('rejects invalid bytes, over-sized files, and excessive dimensions', async () => {
  const limits = { maxBytes: 5 * 1024 * 1024, maxDimension: 4096 };
  await assert.rejects(
    transformUploadedImage({ buffer: Buffer.from('not an image'), size: 12 }, limits),
    ApiError,
  );
  await assert.rejects(
    transformUploadedImage({ buffer: Buffer.alloc(20), size: 20 }, { ...limits, maxBytes: 10 }),
    ApiError,
  );
  await assert.rejects(
    transformUploadedImage(await sampleImage(4097, 1), limits),
    ApiError,
  );
});
