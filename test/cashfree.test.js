import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  cashfreeIdempotencyKey, createCashfreeOrder, createCashfreeRefund,
  createCashfreeUpiLinks, getCashfreeConfig, handleCashfreeWebhook,
  refreshCashfreeRefundStatus, verifyAndMarkCashfreeOrderPaid, verifyCashfreeWebhookSignature,
} from '../services/cashfree.js';

const config = getCashfreeConfig({
  CASHFREE_APP_ID: 'sandbox-app',
  CASHFREE_SECRET_KEY: 'sandbox-secret',
});

test('requires server-side Cashfree credentials and defaults to sandbox', () => {
  assert.equal(config.environment, 'sandbox');
  assert.equal(config.baseUrl, 'https://sandbox.cashfree.com/pg');
  assert.throws(() => getCashfreeConfig({}), error => error.statusCode === 503 && error.expose);
});

test('creates a Cashfree order with server-computed INR amount and an idempotency key', async () => {
  let requestUrl;
  let requestOptions;
  const sessionId = await createCashfreeOrder(config, {
    orderNumber: 'AG-0123456789ABCDEF',
    totalPaise: 1599,
    customer: { uid: 'customer-1', name: 'Customer', email: 'customer@example.test', phone: '9876543210' },
    returnUrl: 'http://localhost:5173/?page=confirmation&payment_order={order_id}',
  }, async (url, options) => {
    requestUrl = url;
    requestOptions = options;
    return { ok: true, json: async () => ({ payment_session_id: 'session-token' }) };
  });

  assert.equal(sessionId, 'session-token');
  assert.equal(requestUrl, 'https://sandbox.cashfree.com/pg/orders');
  assert.equal(requestOptions.headers['x-client-id'], 'sandbox-app');
  assert.equal(requestOptions.headers['x-client-secret'], 'sandbox-secret');
  assert.match(requestOptions.headers['x-idempotency-key'], /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const body = JSON.parse(requestOptions.body);
  assert.equal(body.order_amount, 15.99);
  assert.equal(body.order_currency, 'INR');
  assert.equal(body.order_meta.payment_methods, 'upi');
  assert.equal(body.customer_details.customer_phone, '9876543210');
});

test('verifies Cashfree webhooks using the exact raw body', () => {
  const timestamp = '1780000000000';
  const rawBody = Buffer.from('{"type":"PAYMENT_SUCCESS_WEBHOOK"}');
  const signature = createHmac('sha256', config.secretKey)
    .update(timestamp)
    .update(rawBody)
    .digest('base64');

  assert.equal(verifyCashfreeWebhookSignature(config.secretKey, timestamp, rawBody, signature), true);
  assert.equal(verifyCashfreeWebhookSignature(config.secretKey, timestamp, Buffer.from('{}'), signature), false);
  assert.equal(verifyCashfreeWebhookSignature(config.secretKey, timestamp, rawBody, 'invalid'), false);
});

test('marks an order paid only when Cashfree confirms matching amount and currency', async () => {
  const orderData = {
    orderNumber: 'AG-0123456789ABCDEF',
    totalPaise: 1599,
    paymentStatus: 'pending',
  };
  const orderSnapshot = {
    ref: {},
    get: key => orderData[key],
  };
  const db = {
    runTransaction: callback => callback({
      get: async () => ({ exists: true, get: key => orderData[key] }),
      update: (_ref, values) => Object.assign(orderData, values),
    }),
  };
  const fetchPaidOrder = async () => ({
    ok: true,
    json: async () => ({
      order_id: orderData.orderNumber,
      order_amount: 15.99,
      order_currency: 'INR',
      order_status: 'PAID',
    }),
  });

  const status = await verifyAndMarkCashfreeOrderPaid(db, orderSnapshot, config, fetchPaidOrder);
  assert.equal(status, 'paid');
  assert.equal(orderData.paymentStatus, 'paid');
  assert.equal(orderData.paymentVerified, true);
});

test('does not mark an unpaid Cashfree order as paid', async () => {
  const orderData = { orderNumber: 'AG-0123456789ABCDEF', totalPaise: 1599, paymentStatus: 'pending' };
  const orderSnapshot = { ref: {}, get: key => orderData[key] };
  const db = { runTransaction: async () => { throw new Error('Should not write a pending payment.'); } };
  const fetchPendingOrder = async () => ({
    ok: true,
    json: async () => ({
      order_id: orderData.orderNumber,
      order_amount: 15.99,
      order_currency: 'INR',
      order_status: 'ACTIVE',
    }),
  });

  assert.equal(await verifyAndMarkCashfreeOrderPaid(db, orderSnapshot, config, fetchPendingOrder), 'pending');
  assert.equal(orderData.paymentStatus, 'pending');
  assert.match(cashfreeIdempotencyKey(orderData.orderNumber), /^[0-9a-f-]{36}$/);
});

test('a signed success webhook still requires Cashfree to report the order as paid', async () => {
  const orderData = { orderNumber: 'AG-0123456789ABCDEF', totalPaise: 1599, paymentStatus: 'pending' };
  const orderSnapshot = { ref: {}, get: key => orderData[key] };
  const db = {
    collection: () => ({
      where: () => ({
        limit: () => ({ get: async () => ({ size: 1, docs: [orderSnapshot] }) }),
      }),
    }),
    runTransaction: async () => { throw new Error('An active gateway order must not be written as paid.'); },
  };
  const rawBody = Buffer.from(JSON.stringify({
    type: 'PAYMENT_SUCCESS_WEBHOOK',
    data: {
      order: { order_id: orderData.orderNumber, order_amount: 15.99, order_currency: 'INR' },
      payment: { payment_status: 'SUCCESS' },
    },
  }));
  const timestamp = '1780000000000';
  const signature = createHmac('sha256', config.secretKey).update(timestamp).update(rawBody).digest('base64');
  let gatewayChecks = 0;
  await handleCashfreeWebhook(db, config, {
    'x-webhook-timestamp': timestamp,
    'x-webhook-signature': signature,
  }, rawBody, async () => {
    gatewayChecks++;
    return {
      ok: true,
      json: async () => ({
        order_id: orderData.orderNumber,
        order_amount: 15.99,
        order_currency: 'INR',
        order_status: 'ACTIVE',
      }),
    };
  });

  assert.equal(gatewayChecks, 1);
  assert.equal(orderData.paymentStatus, 'pending');
});

test('serves Cashfree mobile checkout launcher and return pages safely', async () => {
  process.env.FIREBASE_PROJECT_ID ??= 'aromaglowv-d2670';
  process.env.FRONTEND_URL ??= 'http://localhost:5173';
  process.env.NODE_ENV = 'test';

  const { default: app } = await import('../app.js');
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const bad = await fetch(`${baseUrl}/pay/cashfree?session=<script>`);
    assert.equal(bad.status, 400);

    const page = await fetch(`${baseUrl}/pay/cashfree?session=session_valid_token_1234&env=production`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /sdk\.cashfree\.com\/js\/v3\/cashfree\.js/);
    assert.match(html, /\/pay\/cashfree\.js/);

    const js = await fetch(`${baseUrl}/pay/cashfree.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);

    const ret = await fetch(`${baseUrl}/pay/cashfree/return?payment_order=AG-0123456789ABCDEF`);
    assert.equal(ret.status, 200);
    assert.match(await ret.text(), /Order AG-0123456789ABCDEF/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('extracts Cashfree per-app UPI intent links for exact checkout session', async () => {
  const links = await createCashfreeUpiLinks(config, 'session_live_test_1', async (url, options) => {
    assert.equal(url, 'https://sandbox.cashfree.com/pg/orders/sessions');
    const body = JSON.parse(options.body);
    assert.equal(body.payment_session_id, 'session_live_test_1');
    assert.equal(body.payment_method.upi.channel, 'link');
    return {
      ok: true,
      json: async () => ({
        data: {
          payload: {
            gpay: 'tez://upi/pay?pa=merchant@cashfree&am=399.00',
            phonepe: 'phonepe://pay?pa=merchant@cashfree&am=399.00',
            paytm5: 'paytmmp://pay?pa=merchant@cashfree&am=399.00',
            bhim: 'bhim://pay?pa=merchant@cashfree&am=399.00',
            default: 'upi://pay?pa=merchant@cashfree&am=399.00',
            web: 'https://payments.cashfree.com/order/demo',
          },
        },
      }),
    };
  });
  assert.deepEqual(links, {
    gpay: 'tez://upi/pay?pa=merchant@cashfree&am=399.00',
    phonepe: 'phonepe://pay?pa=merchant@cashfree&am=399.00',
    paytm: 'paytmmp://pay?pa=merchant@cashfree&am=399.00',
    bhim: 'bhim://pay?pa=merchant@cashfree&am=399.00',
    default: 'upi://pay?pa=merchant@cashfree&am=399.00',
    web: 'https://payments.cashfree.com/order/demo',
  });
});

test('initiates automatic Cashfree refund on paid order and handles REFUND_STATUS_WEBHOOK', async () => {
  const orderData = {
    orderNumber: 'AG-0123456789ABCDEF',
    customerId: 'cust-1',
    totalPaise: 39900,
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    refundStatus: 'pending',
  };
  const orderSnapshot = {
    ref: {
      async update(values) {
        Object.assign(orderData, values);
      },
    },
    get: key => orderData[key],
  };

  const refundResult = await createCashfreeRefund(
    {},
    orderSnapshot,
    config,
    {
      reason: 'Customer cancelled',
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://sandbox.cashfree.com/pg/orders/AG-0123456789ABCDEF/refunds');
        const body = JSON.parse(options.body);
        assert.equal(body.refund_amount, 399);
        assert.equal(body.refund_id, 'RF_AG0123456789ABCDEF');
        return {
          ok: true,
          json: async () => ({
            cf_refund_id: 'cf-ref-101',
            refund_id: 'RF_AG0123456789ABCDEF',
            refund_status: 'PENDING',
          }),
        };
      },
    },
  );

  assert.equal(refundResult.refundStatus, 'processing');
  assert.equal(orderData.refundId, 'RF_AG0123456789ABCDEF');
  assert.equal(orderData.cfRefundId, 'cf-ref-101');

  const statusAfterPoll = await refreshCashfreeRefundStatus({}, orderSnapshot, config, async url => {
    assert.equal(url, 'https://sandbox.cashfree.com/pg/orders/AG-0123456789ABCDEF/refunds/RF_AG0123456789ABCDEF');
    return {
      ok: true,
      json: async () => ({
        cf_refund_id: 'cf-ref-101',
        refund_id: 'RF_AG0123456789ABCDEF',
        refund_status: 'SUCCESS',
        refund_arn: '205907014017',
      }),
    };
  });

  assert.equal(statusAfterPoll, 'refunded');
  assert.equal(orderData.refundArn, '205907014017');
});
