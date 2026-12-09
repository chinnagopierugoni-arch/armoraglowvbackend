import { Router } from 'express';
import { createOrder } from '../functions/shop.js';
import { db } from '../config/firebase.js';
import { ApiError } from '../middleware/errorHandler.js';
import { requireAuthenticatedUser } from '../middleware/auth.js';
import {
  createCashfreeOrder, getCashfreeConfig, verifyAndMarkCashfreeOrderPaid,
} from '../services/cashfree.js';

const router = Router();
router.use(requireAuthenticatedUser());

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
    const created = await createOrder(db, { auth, data });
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
    if (!frontendUrl) throw new ApiError(503, 'The storefront return URL is not configured.', { expose: true });
    const paymentSessionId = await createCashfreeOrder(config, {
      orderNumber: created.orderNumber,
      totalPaise: snapshot.get('totalPaise'),
      customer: {
        uid: auth.uid,
        name: snapshot.get('customerSnapshot')?.name,
        email: snapshot.get('customerSnapshot')?.email,
        phone,
      },
      returnUrl: `${frontendUrl}/?page=confirmation&payment_order={order_id}`,
    });
    response.status(201).json({
      success: true,
      data: {
        orderId: created.orderId,
        orderNumber: created.orderNumber,
        status: snapshot.get('status'),
        totalPaise: snapshot.get('totalPaise'),
        paymentMethod: 'cashfree',
        paymentSessionId,
        paymentEnvironment: config.environment,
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
    const paymentStatus = await verifyAndMarkCashfreeOrderPaid(db, snapshot, getCashfreeConfig());
    response.json({ success: true, data: { orderNumber, paymentStatus } });
  } catch (error) {
    next(error);
  }
});

router.get('/:orderId', async (request, response, next) => {
  try {
    const snapshot = await db.collection('orders').doc(request.params.orderId).get();
    if (!snapshot.exists || snapshot.get('customerId') !== request.authenticatedUser.uid) {
      throw new ApiError(404, 'Order not found.');
    }
    const { signature: _signature, ...order } = snapshot.data();
    response.json({
      success: true,
      data: {
        id: snapshot.id,
        ...order,
        createdAt: order.createdAt?.toDate?.().toISOString() ?? null,
        history: Array.isArray(order.history) ? order.history : [],
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
