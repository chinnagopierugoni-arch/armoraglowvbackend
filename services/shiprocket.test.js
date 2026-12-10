import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assignShiprocketAwb,
  authenticateShiprocket,
  calculateShippingRates,
  createShiprocketOrder,
  generateShiprocketLabel,
  listShiprocketPickupLocations,
} from './shiprocket.js';

const payload = { order_id: 'AG-TEST-ORDER' };

test('creates a Shiprocket order with the authenticated POST request', async () => {
  let requestUrl;
  let requestOptions;

  const result = await createShiprocketOrder(payload, {
    authenticate: async () => 'mock-token',
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return {
        ok: true,
        status: 200,
        json: async () => ({ order_id: 123, shipment_id: 456 }),
      };
    },
  });

  assert.equal(
    requestUrl,
    'https://apiv2.shiprocket.in/v1/external/orders/create/adhoc',
  );
  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.headers.Authorization, 'Bearer mock-token');
  assert.deepEqual(JSON.parse(requestOptions.body), payload);
  assert.deepEqual(result, { order_id: 123, shipment_id: 456 });
});

test('marks explicit Shiprocket client rejection safe for deliberate retry', async () => {
  await assert.rejects(
    createShiprocketOrder(payload, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => ({
        ok: false,
        status: 422,
        json: async () => ({ message: 'Invalid order data.' }),
      }),
    }),
    error => error.bookingOutcome === 'not_created',
  );
});

test('marks a Shiprocket API-level client rejection safe for deliberate retry', async () => {
  await assert.rejects(
    createShiprocketOrder(payload, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ status_code: 422, message: 'Invalid order data.' }),
      }),
    }),
    error => error.bookingOutcome === 'not_created',
  );
});

test('marks an ambiguous Shiprocket network failure as outcome unknown', async () => {
  await assert.rejects(
    createShiprocketOrder(payload, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => {
        const error = new Error('simulated timeout');
        error.name = 'TimeoutError';
        throw error;
      },
    }),
    error => error.bookingOutcome === 'unknown',
  );
});

test('assigns an AWB using only the stored shipment ID and default courier', async () => {
  let requestUrl;
  let requestOptions;

  const result = await assignShiprocketAwb(67890, {
    authenticate: async () => 'mock-token',
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          awb_assign_status: 1,
          response: {
            data: {
              shipment_id: 67890,
              order_id: 12345,
              awb_code: '321055706540',
            },
          },
        }),
      };
    },
  });

  assert.equal(
    requestUrl,
    'https://apiv2.shiprocket.in/v1/external/courier/assign/awb',
  );
  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.headers.Authorization, 'Bearer mock-token');
  assert.deepEqual(JSON.parse(requestOptions.body), { shipment_id: 67890 });
  assert.equal('courier_id' in JSON.parse(requestOptions.body), false);
  assert.equal('status' in JSON.parse(requestOptions.body), false);
  assert.equal(result.awb_assign_status, 1);
});

test('rejects invalid AWB shipment IDs before authentication or API calls', async () => {
  let calls = 0;
  for (const shipmentId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '67890']) {
    await assert.rejects(
      assignShiprocketAwb(shipmentId, {
        authenticate: async () => {
          calls += 1;
          return 'mock-token';
        },
        fetchImpl: async () => {
          calls += 1;
          throw new Error('fetch must not be called');
        },
      }),
      /positive safe integer/,
    );
  }
  assert.equal(calls, 0);
});

test('classifies domestic awb_assign_status 0 as ambiguous despite awb_assign_error', async () => {
  await assert.rejects(
    assignShiprocketAwb(67890, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          awb_assign_status: 0,
          response: { data: { awb_assign_error: 'Awb Assignment Failed' } },
        }),
      }),
    }),
    error => error.bookingOutcome === 'unknown',
  );
});

for (const status of [400, 409, 500]) {
  test(`classifies HTTP ${status} AWB assignment responses as outcome unknown`, async () => {
    await assert.rejects(
      assignShiprocketAwb(67890, {
        authenticate: async () => 'mock-token',
        fetchImpl: async () => ({
          ok: false,
          status,
          json: async () => ({
            message: 'Shiprocket did not confirm the AWB outcome.',
          }),
        }),
      }),
      error => error.bookingOutcome === 'unknown',
    );
  });
}

test('classifies an AWB rejection without an explicit error as ambiguous', async () => {
  await assert.rejects(
    assignShiprocketAwb(67890, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          awb_assign_status: 0,
          response: { data: {} },
        }),
      }),
    }),
    error => error.bookingOutcome === 'unknown',
  );
});

test('classifies a success response without an AWB code as ambiguous', async () => {
  await assert.rejects(
    assignShiprocketAwb(67890, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          awb_assign_status: 1,
          response: { data: { shipment_id: 67890 } },
        }),
      }),
    }),
    error => error.bookingOutcome === 'unknown',
  );
});

test('classifies an ambiguous AWB network failure as outcome unknown', async () => {
  await assert.rejects(
    assignShiprocketAwb(67890, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => {
        const error = new Error('simulated timeout');
        error.name = 'TimeoutError';
        throw error;
      },
    }),
    error => error.bookingOutcome === 'unknown',
  );
});

test('generates a label for one shipment and validates the returned HTTPS URL', async () => {
  let requestUrl;
  let requestOptions;

  const result = await generateShiprocketLabel(67890, {
    authenticate: async () => 'mock-token',
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          label_created: 1,
          label_url: 'https://labels.example.test/label.pdf',
        }),
      };
    },
  });

  assert.equal(
    requestUrl,
    'https://apiv2.shiprocket.in/v1/external/courier/generate/label',
  );
  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.headers.Authorization, 'Bearer mock-token');
  assert.deepEqual(JSON.parse(requestOptions.body), {
    shipment_id: [67890],
  });
  assert.equal(result.label_created, 1);
  assert.equal(result.label_url, 'https://labels.example.test/label.pdf');
});

test('rejects invalid label shipment IDs before authentication or API calls', async () => {
  let calls = 0;
  for (const shipmentId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '67890']) {
    await assert.rejects(
      generateShiprocketLabel(shipmentId, {
        authenticate: async () => {
          calls += 1;
          return 'mock-token';
        },
        fetchImpl: async () => {
          calls += 1;
          throw new Error('fetch must not be called');
        },
      }),
      /positive safe integer/,
    );
  }
  assert.equal(calls, 0);
});

test('classifies non-2xx and unsuccessful label responses as outcome unknown', async () => {
  for (const status of [400, 409, 500]) {
    await assert.rejects(
      generateShiprocketLabel(67890, {
        authenticate: async () => 'mock-token',
        fetchImpl: async () => ({
          ok: false,
          status,
          json: async () => ({ message: 'Label result is unconfirmed.' }),
        }),
      }),
      error => error.bookingOutcome === 'unknown',
    );
  }

  for (const body of [
    { label_created: 0, not_created: [] },
    { label_created: 1 },
    { label_created: 1, label_url: 'http://labels.example.test/file.pdf' },
    { label_created: 1, label_url: 'javascript:alert(1)' },
    { label_created: 1, label_url: 'https://user:pass@labels.example.test/file.pdf' },
  ]) {
    await assert.rejects(
      generateShiprocketLabel(67890, {
        authenticate: async () => 'mock-token',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => body,
        }),
      }),
      error => error.bookingOutcome === 'unknown',
    );
  }
});

test('classifies a label-generation timeout as outcome unknown', async () => {
  await assert.rejects(
    generateShiprocketLabel(67890, {
      authenticate: async () => 'mock-token',
      fetchImpl: async () => {
        const error = new Error('simulated timeout');
        error.name = 'TimeoutError';
        throw error;
      },
    }),
    error => error.bookingOutcome === 'unknown',
  );
});

test('exposes 503 when Shiprocket credentials are missing', async () => {
  await assert.rejects(
    authenticateShiprocket({ env: {} }),
    error =>
      error.statusCode === 503 &&
      error.expose === true &&
      /SHIPROCKET_EMAIL/.test(error.message),
  );
});

test('exposes 502 when Shiprocket authentication fails or is unreachable', async () => {
  await assert.rejects(
    authenticateShiprocket({
      env: { SHIPROCKET_EMAIL: 'api@example.test', SHIPROCKET_PASSWORD: 'secret' },
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Invalid credentials.' }),
      }),
    }),
    error =>
      error.statusCode === 502 &&
      error.expose === true &&
      /Shiprocket authentication failed \(401\)/.test(error.message),
  );

  await assert.rejects(
    authenticateShiprocket({
      env: { SHIPROCKET_EMAIL: 'api@example.test', SHIPROCKET_PASSWORD: 'secret' },
      fetchImpl: async () => {
        throw new Error('network error');
      },
    }),
    error =>
      error.statusCode === 502 &&
      error.expose === true &&
      /Could not reach Shiprocket/.test(error.message),
  );
});

test('surfaces 400 validation errors and 502 upstream errors for rate and pickup lookups', async () => {
  await assert.rejects(
    calculateShippingRates({
      pickupPostcode: '523002',
      deliveryPostcode: 'bad',
      weight: 0.5,
      authenticate: async () => 'mock-token',
    }),
    error => error.statusCode === 400 && /delivery PIN code/i.test(error.message),
  );

  await assert.rejects(
    listShiprocketPickupLocations({
      authenticate: async () => 'mock-token',
      fetchImpl: async () => ({
        ok: false,
        status: 403,
        json: async () => ({ message: 'Unauthorized Shiprocket account.' }),
      }),
    }),
    error =>
      error.statusCode === 502 &&
      error.expose === true &&
      /Unauthorized Shiprocket account/.test(error.message),
  );
});
