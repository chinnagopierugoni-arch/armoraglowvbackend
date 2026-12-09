import multer from 'multer';
import { ApiError } from '../middleware/errorHandler.js';

export function receiveImage(maxBytes = 5 * 1024 * 1024) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1, fields: 1, fieldSize: 16 * 1024, parts: 2 },
  });
  return function receive(request, response, next) {
  upload.single('image')(request, response, error => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof multer.MulterError) {
      next(new ApiError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
        error.code === 'LIMIT_FILE_SIZE'
          ? `Image uploads are limited to ${Math.floor(maxBytes / (1024 * 1024))} MB.`
          : 'Invalid image upload request.'));
      return;
    }
    next(error);
  });
  };
}
