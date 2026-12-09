import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSkinReportMetadata } from '../utils/skinReportValidation.js';

test('requires explicit adult and image-storage consent', () => {
  assert.throws(
    () => parseSkinReportMetadata(JSON.stringify({ consent: true })),
    error => error.statusCode === 400,
  );
});

test('rejects malformed or oversized consent metadata', () => {
  assert.throws(() => parseSkinReportMetadata('{'), error => error.statusCode === 400);
  assert.throws(() => parseSkinReportMetadata('x'.repeat(16 * 1024 + 1)), error => error.statusCode === 400);
});

test('keeps only bounded user questionnaire fields', () => {
  const result = parseSkinReportMetadata(JSON.stringify({
    consent: true,
    adultConsent: true,
    skinType: ' Combination ',
    concerns: ['Dryness', 'x'.repeat(100), null, 'Acne'],
  }));

  assert.equal(result.skinType, 'Combination');
  assert.deepEqual(result.concerns, ['Dryness', 'x'.repeat(80), 'Acne']);
});
