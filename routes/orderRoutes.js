import { Router } from 'express';
import {
  cancelCustomerOrder,
  createOrder,
  ensureOrderProfileAndAddress,
  requestCustomerOrderReturn,
} from '../functions/shop.js';
import { db } from '../config/firebase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { requireAuthenticatedUser } from '../middleware/auth.js';
import {
  createCashfreeOrder,
  createCashfreeRefund,
  createCashfreeUpiLinks,
  getCashfreeConfig,
  refreshCashfreeRefundStatus,
  verifyAndMarkCashfreeOrderPaid,
} from '../services/cashfree.js';
import {
  serializeFirestoreValue,
  storeRealtimeHub,
} from '../services/storeRealtimeSync.js';

const router = Router();
router.use(requireAuthenticatedUser());

function isConfirmedOrderData(data) {
  return !(data?.paymentMethod === 'cashfree' && data?.paymentStatus !== 'paid');
}

function serializeOrderDoc(snapshot) {
  const { signature: _signature, ...raw } = snapshot.data() ?? {};
  const serialized = serializeFirestoreValue(raw);
  return {
    id: snapshot.id,
    ...serialized,
    createdAt: snapshot.get('createdAt')?.toDate?.().toISOString() ?? serialized.createdAt ?? null,
    history: Array.isArray(serialized.history) ? serialized.history : [],
  };
}

async function fetchCustomerOrdersList(uid) {
  const snap = await db
    .collection('orders')
    .where('customerId', '==', uid)
    .limit(50)
    .get();
  const orders = snap.docs
    .filter(doc => isConfirmedOrderData(doc.data()))
    .map(doc => ({
      order: serializeOrderDoc(doc),
      _createdMs: doc.get('createdAt')?.toMillis?.() ?? 0,
    }))
    .sort((a, b) => b._createdMs - a._createdMs)
    .map(entry => entry.order);

  // Backfill product imageUrl for delivery items when an older order didn't snapshot it.
  const missingImgProductIds = [
    ...new Set(
      orders.flatMap(o =>
        (Array.isArray(o.items) ? o.items : [])
          .filter(i => !i?.imageUrl && typeof i?.productId === 'string' && i.productId)
          .map(i => i.productId),
      ),
    ),
  ];
  if (missingImgProductIds.length) {
    const prodSnaps = await Promise.all(
      missingImgProductIds.slice(0, 30).map(id => db.collection('products').doc(id).get().catch(() => null)),
    );
    const imgMap = new Map();
    for (const p of prodSnaps) {
      if (p?.exists && typeof p.get('imageUrl') === 'string') {
        imgMap.set(p.id, p.get('imageUrl'));
      }
    }
    for (const o of orders) {
      if (Array.isArray(o.items)) {
        o.items = o.items.map(i =>
          !i?.imageUrl && imgMap.has(i?.productId) ? { ...i, imageUrl: imgMap.get(i.productId) } : i,
        );
      }
    }
  }
  return orders;
}

router.get('/stream', async (request, response) => {
  const uid = request.authenticatedUser.uid;
  storeRealtimeHub.startWatchers(db);
  response.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders?.();

  const pushOrders = async () => {
    try {
      const orders = await fetchCustomerOrdersList(uid);
      response.write(`event: orders\ndata: ${JSON.stringify({ orders, updatedAtMs: Date.now() })}\n\n`);
    } catch {}
  };

  await pushOrders();
  const unsubscribe = storeRealtimeHub.subscribeCustomerOrders(uid, () => {
    void pushOrders();
  });
  const ping = setInterval(() => {
    response.write(': ping\n\n');
  }, 25_000);

  request.on('close', () => {
    clearInterval(ping);
    unsubscribe();
    response.end();
  });
});

router.get('/', async (request, response, next) => {
  try {
    const list = await fetchCustomerOrdersList(request.authenticatedUser.uid);
    response.set('Cache-Control', 'no-store');
    response.json({ success: true, data: list });
  } catch (error) {
    next(error);
  }
});

router.post('/', async (request, response, next) => {
  try {
    const data = request.body ?? {};
    if (!['cashfree', 'cod'].includes(data.paymentMethod) ||
        typeof data.addressId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(data.addressId)) {
      throw new ApiError(400, 'Choose a payment method and valid delivery address.');
    }
    const config = data.paymentMethod === 'cashfree' ? getCashfreeConfig() : null;
    const auth = {
      uid: request.authenticatedUser.uid,
      token: request.authenticatedUser.token,
    };
    await ensureOrderProfileAndAddress(db, auth, data);
    const created = await createOrder(db, { auth, data });
    if (data.paymentMethod !== 'cashfree') {
      storeRealtimeHub.notifyOrdersChanged({ orderNumber: created.orderNumber });
      storeRealtimeHub.notifyCustomerOrdersChanged(auth.uid, { orderId: created.orderId });
      storeRealtimeHub.notifyCatalogChanged(db);
      if (created.outOfStockProducts?.length) {
        storeRealtimeHub.notifyOutOfStock({
          orderNumber: created.orderNumber,
          products: created.outOfStockProducts,
        });
      }
    }
    const snapshot = await db.collection('orders').doc(created.orderId).get();
    if (!snapshot.exists || snapshot.get('customerId') !== auth.uid) {
      throw new ApiError(500, 'The order could not be retrieved after checkout.');
    }
    if (data.paymentMethod === 'cod') {
      response.status(201).json({
        success: true,
        data: {
          orderId: created.orderId,
          orderNumber: created.orderNumber,
          status: snapshot.get('status'),
          subtotalPaise: snapshot.get('subtotalPaise') ?? snapshot.get('totalPaise'),
          convenienceFeePaise: snapshot.get('convenienceFeePaise') ?? 600,
          totalPaise: snapshot.get('totalPaise'),
          paymentMethod: 'cod',
        },
      });
      return;
    }
    const phone = snapshot.get('customerSnapshot')?.phone;
    if (typeof phone !== 'string' || !/^\d{10}$/.test(phone)) {
      throw new ApiError(400, 'Add a valid Indian mobile number to your profile or delivery address before paying.');
    }
    const frontendUrl = process.env.FRONTEND_URL?.trim().replace(/\/+$/, '');
    const publicApiUrl = process.env.PUBLIC_API_URL?.trim().replace(/\/+$/, '');
    const requestOrigin = request.get('host') ? `${request.protocol}://${request.get('host')}` : '';
    const returnUrl = data.source === 'mobile' && (publicApiUrl || requestOrigin)
      ? `${publicApiUrl || requestOrigin}/pay/cashfree/return?payment_order={order_id}`
      : frontendUrl
          ? `${frontendUrl}/?page=confirmation&payment_order={order_id}`
          : '';
    if (!returnUrl) throw new ApiError(503, 'The storefront return URL is not configured.', { expose: true });
    const paymentSessionId = await createCashfreeOrder(config, {
      orderNumber: created.orderNumber,
      totalPaise: snapshot.get('totalPaise'),
      customer: {
        uid: auth.uid,
        name: snapshot.get('customerSnapshot')?.name,
        email: snapshot.get('customerSnapshot')?.email,
        phone,
      },
      returnUrl,
    });
    let upiLinks = null;
    try {
      upiLinks = await createCashfreeUpiLinks(config, paymentSessionId);
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') {
        console.warn('Cashfree UPI link fetch fallback:', err?.message ?? err);
      }
    }
    response.status(201).json({
      success: true,
      data: {
        orderId: created.orderId,
        orderNumber: created.orderNumber,
        status: snapshot.get('status'),
        subtotalPaise: snapshot.get('subtotalPaise') ?? snapshot.get('totalPaise'),
        convenienceFeePaise: 0,
        totalPaise: snapshot.get('totalPaise'),
        paymentMethod: 'cashfree',
        paymentSessionId,
        paymentEnvironment: config.environment,
        ...(upiLinks ? { upiLinks } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
});

router.get('/payment-status/:orderNumber', async (request, response, next) => {
  try {
    const { orderNumber } = request.params;
    if (!/^AG-[A-F0-9]{16}$/.test(orderNumber)) throw new ApiError(404, 'Order not found.');
    const orders = await db.collection('orders')
      .where('orderNumber', '==', orderNumber)
      .limit(2)
      .get();
    const snapshot = orders.size === 1 ? orders.docs[0] : null;
    if (!snapshot || snapshot.get('customerId') !== request.authenticatedUser.uid) {
      throw new ApiError(404, 'Order not found.');
    }
    const wasAlreadyPaid = snapshot.get('paymentStatus') === 'paid';
    const paymentStatus = await verifyAndMarkCashfreeOrderPaid(db, snapshot, getCashfreeConfig());
    if (paymentStatus === 'paid') {
      storeRealtimeHub.notifyOrdersChanged({ orderNumber });
      storeRealtimeHub.notifyCustomerOrdersChanged(request.authenticatedUser.uid, { orderNumber });
      if (!wasAlreadyPaid) {
        storeRealtimeHub.notifyCatalogChanged(db);
        storeRealtimeHub.notifyNotificationsChanged({ orderNumber, action: 'payment_confirmed' });
      }
    }
    response.json({ success: true, data: { orderNumber, paymentStatus } });
  } catch (error) {
    next(error);
  }
});

router.post('/:orderId/cancel', async (request, response, next) => {
  try {
    const uid = request.authenticatedUser.uid;
    const { orderId } = request.params;
    const reason = request.body?.reason ?? 'Cancelled by customer';

    // Reconcile pending Cashfree payment before cancelling so paid money is always refunded.
    const preCancelSnap = await db.collection('orders').doc(orderId).get();
    if (
      preCancelSnap.exists &&
      preCancelSnap.get('customerId') === uid &&
      preCancelSnap.get('paymentMethod') === 'cashfree' &&
      preCancelSnap.get('paymentStatus') !== 'paid'
    ) {
      try {
        await verifyAndMarkCashfreeOrderPaid(db, preCancelSnap, getCashfreeConfig());
      } catch {
        // Proceed cleanly even if unpaid or Cashfree is unreachable.
      }
    }

    await cancelCustomerOrder(db, {
      auth: { uid, token: request.authenticatedUser.token },
      data: { orderId, reason },
    });

    const cancelledSnap = await db.collection('orders').doc(orderId).get();
    if (
      cancelledSnap.exists &&
      cancelledSnap.get('paymentMethod') === 'cashfree' &&
      cancelledSnap.get('paymentStatus') === 'paid'
    ) {
      try {
        await createCashfreeRefund(db, cancelledSnap, getCashfreeConfig(), { reason });
      } catch (refundErr) {
        if (process.env.NODE_ENV !== 'test') {
          console.warn('Automatic Cashfree refund initiation deferred:', refundErr?.message ?? refundErr);
        }
      }
    }

    const updated = await db.collection('orders').doc(orderId).get();
    storeRealtimeHub.notifyOrdersChanged({ orderId, action: 'cancelled' });
    storeRealtimeHub.notifyCustomerOrdersChanged(uid, { orderId, action: 'cancelled' });
    storeRealtimeHub.notifyCatalogChanged(db);
    storeRealtimeHub.notifyNotificationsChanged({ orderId, action: 'stock_restored' });
    response.json({ success: true, data: serializeOrderDoc(updated) });
  } catch (error) {
    next(error);
  }
});

router.get('/:orderId/refund-status', async (request, response, next) => {
  try {
    const uid = request.authenticatedUser.uid;
    const snapshot = await db.collection('orders').doc(request.params.orderId).get();
    if (!snapshot.exists || snapshot.get('customerId') !== uid) {
      throw new ApiError(404, 'Order not found.');
    }
    if (snapshot.get('paymentMethod') === 'cashfree' && snapshot.get('paymentStatus') === 'paid') {
      const config = getCashfreeConfig();
      if (snapshot.get('refundId')) {
        await refreshCashfreeRefundStatus(db, snapshot, config);
      } else if (['cancelled', 'returned'].includes(snapshot.get('status'))) {
        await createCashfreeRefund(db, snapshot, config, {
          reason: snapshot.get('cancellationReason') || snapshot.get('returnRequest')?.reason || 'Order refund',
        });
      }
    }
    const refreshed = await db.collection('orders').doc(request.params.orderId).get();
    storeRealtimeHub.notifyOrdersChanged({ orderId: refreshed.id });
    storeRealtimeHub.notifyCustomerOrdersChanged(uid, { orderId: refreshed.id });
    response.json({ success: true, data: serializeOrderDoc(refreshed) });
  } catch (error) {
    next(error);
  }
});

router.post('/:orderId/return', async (request, response, next) => {
  try {
    const uid = request.authenticatedUser.uid;
    const { orderId } = request.params;
    const reason = request.body?.reason;
    await requestCustomerOrderReturn(db, {
      auth: { uid, token: request.authenticatedUser.token },
      data: { orderId, reason },
    });
    const updated = await db.collection('orders').doc(orderId).get();
    storeRealtimeHub.notifyOrdersChanged({ orderId, action: 'return_requested' });
    storeRealtimeHub.notifyCustomerOrdersChanged(uid, { orderId, action: 'return_requested' });
    response.json({ success: true, data: serializeOrderDoc(updated) });
  } catch (error) {
    next(error);
  }
});

router.get('/:orderId', async (request, response, next) => {
  try {
    const snapshot = await db.collection('orders').doc(request.params.orderId).get();
    if (!snapshot.exists || snapshot.get('customerId') !== request.authenticatedUser.uid || !isConfirmedOrderData(snapshot.data())) {
      throw new ApiError(404, 'Order not found.');
    }
    response.json({
      success: true,
      data: serializeOrderDoc(snapshot),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
