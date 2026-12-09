import { ApiError } from '../middleware/errorHandler.js';

export function parseSkinReportMetadata(value) {
  if (typeof value !== 'string' || value.length > 16 * 1024) {
    throw new ApiError(400, 'GlowScan consent information is missing or invalid.');
  }

  let metadata;
  try {
    metadata = JSON.parse(value);
  } catch {
    throw new ApiError(400, 'GlowScan consent information is missing or invalid.');
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata) ||
      metadata.consent !== true || metadata.adultConsent !== true) {
    throw new ApiError(400, 'Confirm the image-analysis and storage consent before continuing.');
  }

  return {
    skinType: typeof metadata.skinType === 'string' && metadata.skinType.trim()
      ? metadata.skinType.trim().slice(0, 40)
      : 'Not specified',
    concerns: Array.isArray(metadata.concerns)
      ? metadata.concerns
        .filter(value => typeof value === 'string')
        .map(value => value.trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 8)
      : [],
  };
}
