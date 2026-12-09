import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../middleware/errorHandler.js';
import {
  buildSkincareRecommendations,
  parseSkincareAssessment,
} from './skincareAssistant.js';

const reportId = 'c0c3b9c9-a44f-4fa2-9fd8-12b7a08a2e8a';

function validAssessment(overrides = {}) {
  return {
    skinType: 'Oily',
    concerns: ['Acne and pimples'],
    goal: 'Clear skin',
    sensitivity: 'no',
    sensitiveIngredients: [],
    currentRoutine: 'sometimes',
    useGlowScanReport: false,
    ...overrides,
  };
}

function product(overrides = {}) {
  return {
    id: 'product-1',
    name: 'Verified Cleanser',
    description: 'Catalogue description.',
    pricePaise: 129900,
    stock: 5,
    active: true,
    imageUrl: 'https://images.example.test/cleanser.jpg',
    categoryId: 'cleansers',
    routineStep: 'cleanser',
    ingredients: ['Water', 'Glycerin'],
    skinTypes: ['Oily'],
    skinConcerns: ['Acne and pimples'],
    directions: 'Use according to label.',
    cautions: [],
    avoidWithIngredients: [],
    ...overrides,
  };
}

test('validates answers and requires explicit GlowScan consent with a report ID', () => {
  assert.equal(parseSkincareAssessment(validAssessment()).skinType, 'Oily');
  assert.throws(() => parseSkincareAssessment(validAssessment({
    sensitivity: 'yes',
    sensitiveIngredients: 'fragrance',
  })), ApiError);
  assert.throws(() => parseSkincareAssessment(validAssessment({
    sensitivity: 'yes',
    sensitiveIngredients: [],
  })), ApiError);
  assert.throws(() => parseSkincareAssessment(validAssessment({
    useGlowScanReport: true,
    glowScanReportId: 'not-a-report-id',
  })), ApiError);
  assert.throws(() => parseSkincareAssessment(validAssessment({
    glowScanReportId: reportId,
  })), ApiError);
});

test('prefers in-stock products and requires declared suitability when profile tags exist', () => {
  const assessment = parseSkincareAssessment(validAssessment());
  const results = buildSkincareRecommendations(assessment, [
    product(),
    product({ id: 'inactive', active: false }),
    product({ id: 'sold-out', stock: 0 }),
    product({ id: 'missing-image', imageUrl: null }),
    product({ id: 'unmatched', skinTypes: ['Dry'], skinConcerns: ['Dryness'] }),
  ]);
  assert.deepEqual(results.morning.map(item => item.id), ['product-1']);
  assert.deepEqual(results.night.map(item => item.id), ['product-1']);
  assert.equal(results.morning[0].price, 1299);
  assert.equal(results.morning[0].image_url, 'https://images.example.test/cleanser.jpg');
});

test('uses out-of-stock catalogue alternatives when no in-stock match exists', () => {
  const assessment = parseSkincareAssessment(validAssessment());
  const results = buildSkincareRecommendations(assessment, [
    product({ stock: 0, skinTypes: [], skinConcerns: [] }),
  ]);

  assert.deepEqual(results.morning.map(item => item.id), ['product-1']);
  assert.deepEqual(results.night.map(item => item.id), ['product-1']);
  assert.ok(results.morning[0].reasons.some(reason => reason.includes('suitability for your skin profile is not specified')));
  assert.ok(results.morning[0].reasons.some(reason => reason.includes('Currently out of stock')));
  assert.ok(results.safetyNotes.some(note => note.includes('cannot be purchased until inventory is replenished')));
});

test('excludes exact declared ingredient sensitivities and products with unknown ingredients', () => {
  const assessment = parseSkincareAssessment(validAssessment({
    sensitivity: 'yes',
    sensitiveIngredients: [' glycerin '],
  }));
  const results = buildSkincareRecommendations(assessment, [
    product(),
    product({ id: 'unknown-ingredients', ingredients: [] }),
    product({ id: 'safe-match', ingredients: ['Water', 'Panthenol'] }),
  ]);
  assert.deepEqual(results.morning.map(item => item.id), ['safe-match']);
});

test('prevents known ingredient conflicts within a routine', () => {
  const assessment = parseSkincareAssessment(validAssessment());
  const results = buildSkincareRecommendations(assessment, [
    product({ id: 'cleanser', routineStep: 'cleanser', avoidWithIngredients: ['retinol'] }),
    product({
      id: 'treatment',
      name: 'Treatment',
      routineStep: 'treatment',
      ingredients: ['Retinol'],
      skinTypes: ['Oily'],
      skinConcerns: ['Acne and pimples'],
    }),
  ]);
  assert.deepEqual(results.night.map(item => item.id), ['cleanser']);
});

test('uses only report skin type and concern context when consent is present', () => {
  const assessment = parseSkincareAssessment(validAssessment({
    skinType: 'Not sure',
    concerns: [],
    goal: 'General skin maintenance',
    useGlowScanReport: true,
    glowScanReportId: reportId,
  }));
  const results = buildSkincareRecommendations(assessment, [
    product({ skinTypes: ['Dry'], skinConcerns: ['Acne and pimples'] }),
  ], {
    skinType: 'Dry',
    concerns: ['Dryness'],
    predictions: { acne: { classId: 2, label: 'Moderate acne estimate' } },
  });
  assert.equal(results.usedGlowScanReport, true);
  assert.deepEqual(results.morning.map(item => item.id), ['product-1']);
  assert.ok(results.morning[0].reasons.some(reason => reason.includes('GlowScan report')));
  assert.ok(results.safetyNotes.some(note => note.includes('not used to diagnose')));
});

test('returns clear empty routines when no catalogue products qualify', () => {
  const assessment = parseSkincareAssessment(validAssessment());
  const results = buildSkincareRecommendations(assessment, []);
  assert.deepEqual(results.morning, []);
  assert.deepEqual(results.night, []);
  assert.ok(results.safetyNotes.length > 0);
});
