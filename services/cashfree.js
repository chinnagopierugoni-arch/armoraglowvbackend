import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { ApiError } from '../middleware/errorHandler.js';

const apiVersion = '2025-01-01';

export function getCashfreeConfig(env = process.env) {
  const appId = env.CASHFREE_APP_ID?.trim();
  const secretKey = env.CASHFREE_SECRET_KEY?.trim();
  const environment = env.CASHFREE_ENV?.trim().toLowerCase() || 'sandbox';
  if (!appId || !secretKey) {
    throw new ApiError(503, 'Cashfree is not configured on the backend. Add CASHFREE_APP_ID and CASHFREE_SECRET_KEY.', { expose: true });
  }
  if (environment !== 'sandbox' && environment !== 'production') {
    throw new ApiError(503, 'CASHFREE_ENV must be either sandbox or production.', { expose: true });
  }
  const publicApiUrl = env.PUBLIC_API_URL?.trim().replace(/\/+$/, '');
  if (publicApiUrl) {
    let url;
    try {
      url = new URL(publicApiUrl);
    } catch {
      throw new ApiError(503, 'PUBLIC_API_URL must be a valid public API origin.', { expose: true });
    }
    if (url.origin !== publicApiUrl) {
      throw new ApiError(503, 'PUBLIC_API_URL must contain only the public API origin, without a path.', { expose: true });
    }
    if (url.protocol !== 'https:' && environment === 'production') {
      throw new ApiError(503, 'PUBLIC_API_URL must use HTTPS for production payments.', { expose: true });
    }
  }
  return {
    appId,
    secretKey,
    environment,
    baseUrl: environment === 'production' ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg',
    webhookUrl: publicApiUrl ? `${publicApiUrl}/api/payments/cashfree/webhook` : undefined,
  };
}

export function cashfreeIdempotencyKey(orderId) {
  const hex = createHash('sha256').update(orderId).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

async function cashfreeRequest(config, path, options = {}, fetchImpl = globalThis.fetch) {
  let response;
  try {
    response = await fetchImpl(`${config.baseUrl}${path}`, {
      ...options,
      headers: {
        'x-client-id': config.appId,
        'x-client-secret': config.secretKey,
        'x-api-version': apiVersion,
        accept: 'application/json',
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
    });
  } catch {
    throw new ApiError(502, 'Cashfree is temporarily unreachable. Please try again.', { expose: true });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(502, 'Cashfree returned an invalid response.', { expose: true });
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(502, 'Cashfree authentication failed. Check the server-side App ID, Secret Key, and environment.', { expose: true });
    }
    throw new ApiError(502, 'Cashfree could not process the payment request. Please try again.', { expose: true });
  }
  return payload;
}

export async function createCashfreeOrder(config, {
  orderNumber, totalPaise, customer, returnUrl,
}, fetchImpl = globalThis.fetch) {
  const orderMeta = { return_url: returnUrl, payment_methods: 'upi' };
  if (config.webhookUrl) orderMeta.notify_url = config.webhookUrl;
  const payload = await cashfreeRequest(config, '/orders', {
    method: 'POST',
    headers: { 'x-idempotency-key': cashfreeIdempotencyKey(orderNumber) },
    body: JSON.stringify({
      order_id: orderNumber,
      order_amount: totalPaise / 100,
      order_currency: 'INR',
      customer_details: {
        customer_id: customer.uid,
        customer_name: customer.name,
        customer_email: customer.email,
        customer_phone: customer.phone,
      },
      order_meta: orderMeta,
      order_note: `AromaGlowV order ${orderNumber}`,
    }),
  }, fetchImpl);
  if (typeof payload?.payment_session_id !== 'string' || !payload.payment_session_id) {
    throw new ApiError(502, 'Cashfree did not return a payment session. Please retry.', { expose: true });
  }
  return payload.payment_session_id;
}

export async function createCashfreeUpiLinks(config, paymentSessionId, fetchImpl = globalThis.fetch) {
  if (typeof paymentSessionId !== 'string' || !paymentSessionId.trim()) return null;
  const payload = await cashfreeRequest(config, '/orders/sessions', {
    method: 'POST',
    body: JSON.stringify({
      payment_session_id: paymentSessionId.trim(),
      payment_method: {
        upi: { channel: 'link' },
      },
    }),
  }, fetchImpl);
  const rawLinks = payload?.data?.payload;
  if (!rawLinks || typeof rawLinks !== 'object' || Array.isArray(rawLinks)) {
    return null;
  }
  const cleanUrl = value => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const defaultUpi = cleanUrl(rawLinks.default);
  const queryTail = defaultUpi && defaultUpi.startsWith('upi://pay?')
    ? defaultUpi.slice('upi://pay?'.length)
    : '';
  const links = {
    ...(cleanUrl(rawLinks.gpay) ? { gpay: cleanUrl(rawLinks.gpay) } : (queryTail ? { gpay: `tez://upi/pay?${queryTail}` } : {})),
    ...(cleanUrl(rawLinks.phonepe) ? { phonepe: cleanUrl(rawLinks.phonepe) } : (queryTail ? { phonepe: `phonepe://pay?${queryTail}` } : {})),
    ...((cleanUrl(rawLinks.paytm) || cleanUrl(rawLinks.paytm5))
      ? { paytm: cleanUrl(rawLinks.paytm) || cleanUrl(rawLinks.paytm5) }
      : (queryTail ? { paytm: `paytmmp://pay?${queryTail}` } : {})),
    ...(cleanUrl(rawLinks.bhim) ? { bhim: cleanUrl(rawLinks.bhim) } : (queryTail ? { bhim: `bhim://pay?${queryTail}` } : {})),
    ...(defaultUpi ? { default: defaultUpi } : {}),
    ...(cleanUrl(rawLinks.web) ? { web: cleanUrl(rawLinks.web) } : {}),
  };
  return Object.keys(links).length ? links : null;
}

export function verifyCashfreeWebhookSignature(secretKey, timestamp, rawBody, signature) {
  if (!secretKey || !timestamp || !Buffer.isBuffer(rawBody) ||
      typeof signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
  const expected = createHmac('sha256', secretKey)
    .update(timestamp)
    .update(rawBody)
    .digest();
  const received = Buffer.from(signature, 'base64');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function amountToPaise(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) return null;
  const paise = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(paise) ? paise : null;
}

async function findOrderByNumber(db, orderNumber) {
  const orders = await db.collection('orders')
    .where('orderNumber', '==', orderNumber)
    .limit(2)
    .get();
  return orders.size === 1 ? orders.docs[0] : null;
}

async function markOrderPaid(db, orderSnapshot, orderNumber, totalPaise) {
  const ref = orderSnapshot.ref;
  return db.runTransaction(async transaction => {
    const current = await transaction.get(ref);
    if (!current.exists || current.get('orderNumber') !== orderNumber ||
        current.get('totalPaise') !== totalPaise) return false;
    if (current.get('paymentStatus') === 'paid') return true;

    const rawItems = typeof current.data === 'function' ? current.data()?.items : current.get('items');
    const validItems = Array.isArray(rawItems)
      ? rawItems.filter(item => item?.productId && Number.isInteger(item.quantity) && item.quantity > 0)
      : [];
    const needsStockDeduction =
      current.get('paymentMethod') === 'cashfree' &&
      current.get('stockDeducted') === false &&
      validItems.length > 0 &&
      typeof db?.collection === 'function';

    let productSnaps = [];
    let notifSnaps = [];
    if (needsStockDeduction) {
      const productRefs = validItems.map(item => db.collection('products').doc(item.productId));
      const notifRefs = validItems.map(item =>
        db.collection('adminNotifications').doc(`out_of_stock_${item.productId}`),
      );
      productSnaps = await Promise.all(productRefs.map(r => transaction.get(r)));
      notifSnaps = await Promise.all(notifRefs.map(r => transaction.get(r)));
    }

    if (needsStockDeduction) {
      const customerName =
        (typeof current.data === 'function' ? current.data()?.customerSnapshot?.name : current.get('customerSnapshot')?.name) ??
        'Customer';
      for (const [idx, item] of validItems.entries()) {
        const prodSnap = productSnaps[idx];
        if (!prodSnap?.exists) continue;
        const currentStock = Number.isInteger(prodSnap.get('stock')) ? prodSnap.get('stock') : 0;
        const remainingStock = Math.max(0, currentStock - item.quantity);
        transaction.update(prodSnap.ref, {
          stock: remainingStock,
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (remainingStock <= 0) {
          const notifSnap = notifSnaps[idx];
          const notifRef = notifSnap?.ref ?? db.collection('adminNotifications').doc(`out_of_stock_${prodSnap.id}`);
          const productName = item.name || prodSnap.get('name') || 'Product';
          const alertDoc = {
            type: 'out_of_stock',
            severity: 'critical',
            productId: prodSnap.id,
            productName,
            stock: remainingStock,
            purchasedQuantity: item.quantity,
            orderId: current.id ?? orderSnapshot.id ?? orderNumber,
            orderNumber,
            customerName,
            message: `${productName} is now out of stock (0 left after order ${orderNumber}).`,
            resolved: false,
            acknowledged: false,
            triggeredAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };
          if (notifSnap?.exists) {
            transaction.update(notifRef, alertDoc);
          } else if (typeof transaction.create === 'function') {
            transaction.create(notifRef, alertDoc);
          } else if (typeof transaction.set === 'function') {
            transaction.set(notifRef, alertDoc);
          }
        }
      }
    }

    transaction.update(ref, {
      paymentStatus: 'paid',
      paymentVerified: true,
      ...(needsStockDeduction ? { stockDeducted: true } : {}),
      paidAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
}

async function fetchCashfreeOrder(config, orderNumber, fetchImpl) {
  return cashfreeRequest(config, `/orders/${encodeURIComponent(orderNumber)}`, {}, fetchImpl);
}

export async function verifyAndMarkCashfreeOrderPaid(db, orderSnapshot, config, fetchImpl = globalThis.fetch) {
  const orderNumber = orderSnapshot.get('orderNumber');
  const totalPaise = orderSnapshot.get('totalPaise');
  if (typeof orderNumber !== 'string' || !Number.isSafeInteger(totalPaise) || totalPaise < 0) {
    throw new ApiError(409, 'This order is not ready for payment verification.');
  }
  const gatewayOrder = await fetchCashfreeOrder(config, orderNumber, fetchImpl);
  if (gatewayOrder?.order_id !== orderNumber ||
      amountToPaise(gatewayOrder.order_amount) !== totalPaise ||
      gatewayOrder.order_currency !== 'INR') {
    throw new ApiError(502, 'Cashfree order details do not match this order.', { expose: true });
  }
  if (gatewayOrder.order_status !== 'PAID') return 'pending';
  const updated = await markOrderPaid(db, orderSnapshot, orderNumber, totalPaise);
  if (!updated) throw new ApiError(409, 'This order changed before its payment could be confirmed.');
  return 'paid';
}

export async function createCashfreeRefund(
  db,
  orderSnapshot,
  config,
  { reason = 'Order cancelled by customer', fetchImpl = globalThis.fetch } = {},
) {
  const orderNumber = orderSnapshot.get('orderNumber');
  const totalPaise = orderSnapshot.get('totalPaise');
  const paymentStatus = orderSnapshot.get('paymentStatus');
  const paymentMethod = orderSnapshot.get('paymentMethod');

  if (paymentMethod !== 'cashfree' || paymentStatus !== 'paid') {
    return { refundStatus: 'not_required' };
  }

  const existingRefundStatus = orderSnapshot.get('refundStatus');
  const existingRefundId = orderSnapshot.get('refundId');
  if (
    (existingRefundStatus === 'initiated' || existingRefundStatus === 'refunded' || existingRefundStatus === 'processing') &&
    typeof existingRefundId === 'string' &&
    existingRefundId.trim()
  ) {
    return {
      refundStatus: existingRefundStatus,
      refundId: existingRefundId,
      refundArn: orderSnapshot.get('refundArn') ?? null,
    };
  }

  if (typeof orderNumber !== 'string' || !Number.isSafeInteger(totalPaise) || totalPaise <= 0) {
    throw new ApiError(409, 'This order is not eligible for a Cashfree refund.');
  }

  const refundId = `RF_${orderNumber.replace(/[^A-Za-z0-9]/g, '')}`;
  const cleanNote = String(reason || 'Order refund').trim().slice(0, 240);

  let payload;
  try {
    payload = await cashfreeRequest(
      config,
      `/orders/${encodeURIComponent(orderNumber)}/refunds`,
      {
        method: 'POST',
        headers: { 'x-idempotency-key': cashfreeIdempotencyKey(`refund:${orderNumber}`) },
        body: JSON.stringify({
          refund_amount: Number((totalPaise / 100).toFixed(2)),
          refund_id: refundId,
          refund_note: cleanNote,
          refund_speed: 'STANDARD',
        }),
      },
      fetchImpl,
    );
  } catch (err) {
    await orderSnapshot.ref.update({
      refundStatus: 'failed',
      refundNote: cleanNote,
      refundUpdatedAt: FieldValue.serverTimestamp(),
    });
    throw err;
  }

  const mappedStatus = mapCashfreeRefundStatus(payload?.refund_status);
  const update = {
    refundStatus: mappedStatus,
    refundId: payload?.refund_id || refundId,
    cfRefundId: payload?.cf_refund_id ? String(payload.cf_refund_id) : null,
    refundArn: payload?.refund_arn || null,
    refundAmountPaise: totalPaise,
    refundNote: cleanNote,
    refundUpdatedAt: FieldValue.serverTimestamp(),
    ...(mappedStatus === 'refunded' ? { refundedAt: FieldValue.serverTimestamp() } : {}),
  };
  await orderSnapshot.ref.update(update);
  return {
    refundStatus: mappedStatus,
    refundId: update.refundId,
    cfRefundId: update.cfRefundId,
    refundArn: update.refundArn,
  };
}

export function mapCashfreeRefundStatus(rawStatus) {
  switch (String(rawStatus ?? '').trim().toUpperCase()) {
    case 'SUCCESS':
      return 'refunded';
    case 'PENDING':
      return 'processing';
    case 'ONHOLD':
      return 'onhold';
    case 'CANCELLED':
    case 'FAILED':
      return 'failed';
    default:
      return 'initiated';
  }
}

export async function refreshCashfreeRefundStatus(
  db,
  orderSnapshot,
  config,
  fetchImpl = globalThis.fetch,
) {
  const orderNumber = orderSnapshot.get('orderNumber');
  const refundId = orderSnapshot.get('refundId');
  if (typeof orderNumber !== 'string' || typeof refundId !== 'string' || !refundId.trim()) {
    return orderSnapshot.get('refundStatus') ?? 'pending';
  }
  const payload = await cashfreeRequest(
    config,
    `/orders/${encodeURIComponent(orderNumber)}/refunds/${encodeURIComponent(refundId.trim())}`,
    {},
    fetchImpl,
  );
  const mappedStatus = mapCashfreeRefundStatus(payload?.refund_status);
  await orderSnapshot.ref.update({
    refundStatus: mappedStatus,
    cfRefundId: payload?.cf_refund_id ? String(payload.cf_refund_id) : (orderSnapshot.get('cfRefundId') ?? null),
    refundArn: payload?.refund_arn || orderSnapshot.get('refundArn') || null,
    refundUpdatedAt: FieldValue.serverTimestamp(),
    ...(mappedStatus === 'refunded' ? { refundedAt: FieldValue.serverTimestamp() } : {}),
  });
  return mappedStatus;
}

export async function handleCashfreeWebhook(db, config, headers, rawBody, fetchImpl = globalThis.fetch) {
  const timestamp = headers['x-webhook-timestamp'];
  const signature = headers['x-webhook-signature'];
  if (!verifyCashfreeWebhookSignature(config.secretKey, timestamp, rawBody, signature)) {
    throw new ApiError(401, 'Invalid Cashfree webhook signature.');
  }
  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new ApiError(400, 'Invalid Cashfree webhook body.');
  }

  if (event?.type === 'REFUND_STATUS_WEBHOOK' && event?.data?.refund) {
    const refund = event.data.refund;
    const orderNumber = refund?.order_id;
    if (typeof orderNumber !== 'string' || !orderNumber.trim()) return { customerId: null };
    const orderSnapshot = await findOrderByNumber(db, orderNumber.trim());
    if (!orderSnapshot) return { customerId: null };
    const mappedStatus = mapCashfreeRefundStatus(refund.refund_status);
    await orderSnapshot.ref.update({
      refundStatus: mappedStatus,
      ...(refund.refund_id ? { refundId: String(refund.refund_id) } : {}),
      ...(refund.cf_refund_id ? { cfRefundId: String(refund.cf_refund_id) } : {}),
      ...(refund.refund_arn ? { refundArn: String(refund.refund_arn) } : {}),
      refundUpdatedAt: FieldValue.serverTimestamp(),
      ...(mappedStatus === 'refunded' ? { refundedAt: FieldValue.serverTimestamp() } : {}),
    });
    return { customerId: orderSnapshot.get('customerId') ?? null, orderNumber };
  }

  const payment = event?.data?.payment;
  const order = event?.data?.order;
  if (payment?.payment_status !== 'SUCCESS' ||
      typeof order?.order_id !== 'string' ||
      order.order_currency !== 'INR') return { customerId: null };

  const orderSnapshot = await findOrderByNumber(db, order.order_id);
  if (!orderSnapshot) return { customerId: null };
  if (amountToPaise(order.order_amount) !== orderSnapshot.get('totalPaise')) {
    throw new ApiError(409, 'Cashfree webhook order amount does not match.');
  }
  await verifyAndMarkCashfreeOrderPaid(db, orderSnapshot, config, fetchImpl);
  return { customerId: orderSnapshot.get('customerId') ?? null, orderNumber: order.order_id };
}
