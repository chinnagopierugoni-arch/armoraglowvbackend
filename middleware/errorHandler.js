import { DomainError } from '../functions/shared/domainError.js';

export class ApiError extends Error {
  constructor(statusCode, message, { expose = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.expose = expose;
  }
}

export function notFoundHandler(_request, _response, next) {
  next(new ApiError(404, 'Route not found.'));
}

export function errorHandler(error, _request, response, next) {
  if (response.headersSent) {
    next(error);
    return;
  }

  const domainStatus = error instanceof DomainError
    ? ({
      'invalid-argument': 400,
      unauthenticated: 401,
      'permission-denied': 403,
      'not-found': 404,
      'already-exists': 409,
      'failed-precondition': 409,
      'resource-exhausted': 429,
    }[error.code] ?? 500)
    : null;
  const statusCode = Number.isInteger(error?.statusCode)
    ? error.statusCode
    : domainStatus ?? (error?.type === 'entity.too.large'
      ? 413
      : error instanceof SyntaxError && 'body' in error
        ? 400
        : 500);

  if (statusCode >= 500) {
    console.error('API request failed:', error);
    response.status(statusCode).json({
      success: false,
      error: error instanceof ApiError && error.expose
        ? error.message
        : statusCode === 503 ? 'Service temporarily unavailable.' : 'Internal server error.',
    });
    return;
  }

  const message = error instanceof ApiError || error instanceof DomainError
    ? error.message
    : statusCode === 413
      ? 'Request body is too large.'
      : statusCode === 400
        ? 'Invalid JSON body.'
        : 'Request could not be completed.';

  response.status(statusCode).json({ success: false, error: message });
}
