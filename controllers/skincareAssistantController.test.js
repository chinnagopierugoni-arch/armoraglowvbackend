import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../middleware/errorHandler.js';
import { createSkincareRecommendationHandler } from './skincareAssistantController.js';

const reportId = 'c0c3b9c9-a44f-4fa2-9fd8-12b7a08a2e8a';

function request(overrides = {}) {
  return {
    authenticatedUser: { uid: 'customer-one' },
    body: {
      skinType: 'Oily',
      concerns: ['Acne and pimples'],
      goal: 'Clear skin',
      sensitivity: 'no',
      sensitiveIngredients: [],
      currentRoutine: 'sometimes',
      useGlowScanReport: false,
      ...overrides,
    },
  };
}

function mockDb({ reportExists = true } = {}) {
  const reads = [];
  const db = {
    collection(name) {
      if (name === 'profiles') {
        return {
          doc(uid) {
            reads.push(['profile', uid]);
            return {
              collection(collectionName) {
                assert.equal(collectionName, 'skinReports');
                return {
                  doc(id) {
                    reads.push(['report', uid, id]);
                    return {
                      async get() {
                        return {
                          exists: reportExists,
                          data: () => ({ skinType: 'Oily', concerns: ['Acne and pimples'] }),
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (name === 'products') {
        return {
          where(field, operator, value) {
            reads.push(['products', field, operator, value]);
            return {
              limit(count) {
                reads.push(['limit', count]);
                return this;
              },
              async get() {
                return {
                  docs: [{
                    id: 'product-one',
                    data: () => ({
                      name: 'Cleanser',
                      active: true,
                      pricePaise: 50000,
                      stock: 2,
                      imageUrl: 'https://images.example.test/product.jpg',
                      routineStep: 'cleanser',
                      ingredients: ['Water'],
                      skinTypes: ['Oily'],
                      skinConcerns: ['Acne and pimples'],
                    }),
                  }],
                };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  };
  return { db, reads };
}

function response() {
  return {
    value: undefined,
    json(value) { this.value = value; },
  };
}

test('does not read a GlowScan report unless the customer opts in', async () => {
  const { db, reads } = mockDb();
  const result = response();
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('External requests are not allowed in this test.');
  };
  try {
    await createSkincareRecommendationHandler(db)(request(), result, error => { throw error; });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(reads, [['products', 'active', '==', true], ['limit', 200]]);
  assert.equal(fetchCalls, 0);
  assert.equal(result.value.success, true);
  assert.equal(result.value.data.morning[0].id, 'product-one');
});

test('reads only the authenticated customer report and returns not-found for another customer’s report', async () => {
  const { db, reads } = mockDb({ reportExists: false });
  const result = response();
  let nextError;
  await createSkincareRecommendationHandler(db)(
    request({ useGlowScanReport: true, glowScanReportId: reportId }),
    result,
    error => { nextError = error; },
  );
  assert.deepEqual(reads, [['profile', 'customer-one'], ['report', 'customer-one', reportId]]);
  assert.ok(nextError instanceof ApiError);
  assert.equal(nextError.statusCode, 404);
  assert.equal(result.value, undefined);
});
