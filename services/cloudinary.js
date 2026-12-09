import { v2 as cloudinary } from 'cloudinary';
import { ApiError } from '../middleware/errorHandler.js';

let configuredUrl;

function getCloudinary() {
  const url = process.env.CLOUDINARY_URL?.trim();
  if (!url) {
    throw new ApiError(503, 'Image storage is not configured on the backend.');
  }
  if (url !== process.env.CLOUDINARY_URL) {
    throw new ApiError(503, 'Cloudinary configuration must not contain surrounding whitespace.');
  }
  if (configuredUrl !== url) {
    try {
      cloudinary.config(true);
      const { cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret } = cloudinary.config();
      if (!cloudName || !apiKey || !apiSecret) {
        throw new Error('incomplete configuration');
      }
      configuredUrl = url;
    } catch (error) {
      console.error('Cloudinary configuration failed:', error?.name ?? 'configuration error');
      throw new ApiError(503, 'Cloudinary is not configured correctly on the backend.');
    }
  }
  return cloudinary;
}

export async function uploadCloudinaryImage(buffer, { publicId, type = 'upload' }) {
  const client = getCloudinary();
  return new Promise((resolve, reject) => {
    const stream = client.uploader.upload_stream({
      public_id: publicId,
      overwrite: false,
      resource_type: 'image',
      type,
      ...(type === 'authenticated' ? { headers: 'X-Robots-Tag: noindex' } : {}),
      transformation: [{ width: 1600, height: 1600, crop: 'limit', quality: 'auto', fetch_format: 'auto' }],
    }, (error, result) => {
      if (error || !result?.public_id || !result.secure_url) {
        console.error('Cloudinary image upload failed:', error?.http_code ?? error?.name ?? 'invalid response');
        reject(new ApiError(502, 'The image could not be uploaded.'));
        return;
      }
      resolve(result);
    });
    stream.end(buffer);
  });
}

export async function deleteCloudinaryImage(publicId, type = 'upload') {
  const client = getCloudinary();
  try {
    const result = await client.uploader.destroy(publicId, {
      resource_type: 'image',
      type,
      invalidate: true,
    });
    if (result.result !== 'ok' && result.result !== 'not found') {
      console.error('Cloudinary image deletion returned an unexpected result:', result.result);
      throw new ApiError(502, 'The image could not be removed from external storage.');
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error('Cloudinary image deletion failed:', error?.http_code ?? error?.name ?? 'unknown error');
    throw new ApiError(502, 'The image could not be removed from external storage.');
  }
}

export function authenticatedCloudinaryUrl(publicId) {
  const client = getCloudinary();
  return client.url(publicId, {
    secure: true,
    type: 'authenticated',
    sign_url: true,
    resource_type: 'image',
    format: 'webp',
    transformation: [{ width: 512, height: 512, crop: 'fill', gravity: 'auto', quality: 'auto' }],
  });
}
