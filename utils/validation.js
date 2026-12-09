import { ApiError } from '../middleware/errorHandler.js';

const controlCharacters = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const phonePattern = /^\+?[0-9\s().-]+$/;

export function requireObjectBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'A JSON object is required.');
  }
  return body;
}

export function normalizeText(value, field, { required = false, maxLength, multiline = false } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') {
    throw new ApiError(400, `${field} must be a string.`);
  }

  const normalized = value.normalize('NFKC').replace(/\r\n?/g, '\n').replace(controlCharacters, '');
  const text = multiline ? normalized.trim() : normalized.replace(/\s+/g, ' ').trim();
  if (required && !text) throw new ApiError(400, `${field} is required.`);
  if (text.length > maxLength) throw new ApiError(400, `${field} must be at most ${maxLength} characters.`);
  return text;
}

export function normalizeEmail(value) {
  const email = normalizeText(value, 'Email', { required: true, maxLength: 254 }).toLowerCase();
  if (!emailPattern.test(email)) throw new ApiError(400, 'Email must be a valid email address.');
  return email;
}

export function normalizePhone(value, { required = false } = {}) {
  const phone = normalizeText(value, 'Phone', { required, maxLength: 30 });
  if (!phone) return '';

  const digitCount = phone.replace(/\D/g, '').length;
  if (!phonePattern.test(phone) || digitCount < 7 || digitCount > 15) {
    throw new ApiError(400, 'Phone must contain 7 to 15 digits and use a valid phone format.');
  }
  return phone;
}
