import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../middleware/errorHandler.js';
import { normalizeEmail, normalizePhone, normalizeText } from '../utils/validation.js';

test('normalizes and validates email addresses', () => {
  assert.equal(normalizeEmail('  CUSTOMER@Example.COM  '), 'customer@example.com');
  assert.throws(() => normalizeEmail('not-an-email'), ApiError);
});

test('requires non-empty text and enforces the maximum length', () => {
  assert.throws(() => normalizeText('  ', 'Name', { required: true, maxLength: 10 }), ApiError);
  assert.throws(() => normalizeText('12345678901', 'Name', { maxLength: 10 }), ApiError);
});

test('allows an omitted optional phone and rejects malformed phone values', () => {
  assert.equal(normalizePhone(undefined), '');
  assert.throws(() => normalizePhone('123'), ApiError);
});
