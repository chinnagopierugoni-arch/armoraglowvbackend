import assert from 'node:assert/strict';
import test from 'node:test';
import { v2 as cloudinary } from 'cloudinary';
import { ApiError } from '../middleware/errorHandler.js';
import { uploadCloudinaryImage } from '../services/cloudinary.js';

test('fails clearly when CLOUDINARY_URL is missing', async () => {
  const previousUrl = process.env.CLOUDINARY_URL;
  delete process.env.CLOUDINARY_URL;
  try {
    await assert.rejects(
      uploadCloudinaryImage(Buffer.from('image'), { publicId: 'test-image' }),
      error => error instanceof ApiError && error.statusCode === 503,
    );
  } finally {
    if (previousUrl === undefined) delete process.env.CLOUDINARY_URL;
    else process.env.CLOUDINARY_URL = previousUrl;
  }
});

test('loads server credentials from CLOUDINARY_URL and returns the secure upload URL', async () => {
  const previousUrl = process.env.CLOUDINARY_URL;
  const previousUpload = cloudinary.uploader.upload_stream;
  process.env.CLOUDINARY_URL = 'cloudinary://test-key:test-secret@test-cloud';
  cloudinary.uploader.upload_stream = (options, callback) => ({
    end(buffer) {
      assert.equal(buffer.toString(), 'webp-image');
      assert.equal(options.public_id, 'test-image');
      callback(null, {
        public_id: 'test-image',
        secure_url: 'https://res.cloudinary.com/test-cloud/image/upload/test-image.webp',
      });
    },
  });

  try {
    const result = await uploadCloudinaryImage(Buffer.from('webp-image'), { publicId: 'test-image' });
    assert.equal(result.secure_url, 'https://res.cloudinary.com/test-cloud/image/upload/test-image.webp');
  } finally {
    cloudinary.uploader.upload_stream = previousUpload;
    if (previousUrl === undefined) delete process.env.CLOUDINARY_URL;
    else process.env.CLOUDINARY_URL = previousUrl;
  }
});
