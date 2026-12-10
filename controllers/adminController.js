
import { FieldValue } from '../functions/shared/firebaseAdmin.js';
import {
  createCashfreeRefund,
  getCashfreeConfig,
} from '../services/cashfree.js';
import {
  testShiprocketConnection,
  checkCourierServiceability,
  calculateShippingRates,
  listShiprocketPickupLocations,
} from '../services/shiprocket.js';
import { ApiError } from '../middleware/errorHandler.js';
import { db } from '../config/firebase.js';
import { auth } from '../config/firebaseAuth.js';
import { storeRealtimeHub } from '../services/storeRealtimeSync.js';
import {
  acknowledgeAdminNotification,
  getAdminDashboard,
  assignShiprocketAwbForAdmin,
  createShiprocketOrderForAdmin,
  generateShiprocketLabelForAdmin,
  getAdminCustomerDetail,
  getAdminCustomerRecordDetail,
  getAdminEnquiryDetail,
  listAdminCategories,
  listAdminCustomerRecords,
  listAdminOrders,
  listAdminProducts,
  listAdminEnquiries,
  listAdminNotifications,
  saveAdminCategory,
  setAdminInventory,
  setAdminProductAvailability,
  setAdminEnquiryStatus,
  listAdminCustomers,
  listAdminPayments,
  listAdminCoupons,
  saveAdminCoupon,
  setAdminCouponStatus,
} from '../functions/admin.js';
import { addProduct, updateOrderStatus } from '../functions/shop.js';

function domainRequest(request) {
  const identity = request.authenticatedUser;
  return {
    auth: { uid: identity.uid, token: identity.token },
    data: request.body ?? {},
  };
}

const operations = {
  testShiprocketConnection: () => testShiprocketConnection(),
  listShiprocketPickupLocations: () => listShiprocketPickupLocations(),
  createShiprocketOrder: request =>
    createShiprocketOrderForAdmin(db, domainRequest(request)),
  assignShiprocketAwb: request =>
    assignShiprocketAwbForAdmin(db, domainRequest(request)),
  generateShiprocketLabel: request =>
    generateShiprocketLabelForAdmin(db, domainRequest(request)),

  checkCourierServiceability: request =>
    checkCourierServiceability({
      pickupPostcode: request.body?.pickupPostcode,
      deliveryPostcode: request.body?.deliveryPostcode,
      weight: Number(request.body?.weight),
      cod: request.body?.cod === true,
    }),

  calculateShippingRates: request =>
    calculateShippingRates({
      pickupPostcode: request.body?.pickupPostcode,
      deliveryPostcode: request.body?.deliveryPostcode,
      weight: Number(request.body?.weight),
      cod: request.body?.cod === true,
    }),

  getAdminDashboard: request => getAdminDashboard(db, domainRequest(request)),
  listAdminNotifications: request => listAdminNotifications(db, domainRequest(request)),
  acknowledgeAdminNotification: request => acknowledgeAdminNotification(db, domainRequest(request)),
  listAdminProducts: request => listAdminProducts(db, domainRequest(request)),
  listAdminCategories: request => listAdminCategories(db, domainRequest(request)),
  saveAdminCategory: request => saveAdminCategory(db, domainRequest(request)),
  setAdminProductAvailability: request => setAdminProductAvailability(db, domainRequest(request)),
  setAdminInventory: request => setAdminInventory(db, domainRequest(request)),
  listAdminCustomers: request => listAdminCustomers(db, auth, domainRequest(request)),
  getAdminCustomerDetail: request => getAdminCustomerDetail(db, auth, domainRequest(request)),
  listAdminCustomerRecords: request => listAdminCustomerRecords(db, domainRequest(request)),
  getAdminCustomerRecordDetail: request => getAdminCustomerRecordDetail(db, domainRequest(request)),
  listAdminEnquiries: request => listAdminEnquiries(db, domainRequest(request)),
  getAdminEnquiryDetail: request => getAdminEnquiryDetail(db, domainRequest(request)),
  setAdminEnquiryStatus: request => setAdminEnquiryStatus(db, domainRequest(request)),
  listAdminPayments: request => listAdminPayments(db, domainRequest(request)),
  listAdminCoupons: request => listAdminCoupons(db, domainRequest(request)),
  saveAdminCoupon: request => saveAdminCoupon(db, domainRequest(request)),
  setAdminCouponStatus: request => setAdminCouponStatus(db, domainRequest(request)),
  listAdminOrders: request => listAdminOrders(db, domainRequest(request)),
  acceptOrder: request => updateOrderStatus(db, domainRequest(request), 'accepted'),
  changeOrderStatus: async request => {
    const res = await updateOrderStatus(db, domainRequest(request));
    if (request.body?.status === 'returned' && request.body?.orderId) {
      const snap = await db.collection('orders').doc(request.body.orderId).get();
      if (snap.exists && snap.get('paymentMethod') === 'cashfree' && snap.get('paymentStatus') === 'paid') {
        try {
          await createCashfreeRefund(db, snap, getCashfreeConfig(), {
            reason: request.body?.reason || 'Order returned',
          });
        } catch (err) {
          if (process.env.NODE_ENV !== 'test') {
            console.warn('Return refund initiation deferred:', err?.message ?? err);
          }
        }
      }
    }
    return res;
  },
  processOrderRefund: async request => {
    const orderId = request.body?.orderId;
    if (typeof orderId !== 'string' || !/^[a-f0-9]{64}$/.test(orderId)) {
      throw new ApiError(400, 'Invalid order ID.');
    }
    const snap = await db.collection('orders').doc(orderId).get();
    if (!snap.exists) throw new ApiError(404, 'Order not found.');
    return createCashfreeRefund(db, snap, getCashfreeConfig(), {
      reason: request.body?.reason || snap.get('cancellationReason') || snap.get('returnRequest')?.reason || 'Order refund',
    });
  },
  createProduct: request => addProduct(db, domainRequest(request)),
};

const CATALOG_MUTATING_OPS = new Set([
  'saveAdminCategory',
  'setAdminProductAvailability',
  'setAdminInventory',
  'createProduct',
]);

const ORDER_MUTATING_OPS = new Set([
  'acceptOrder',
  'changeOrderStatus',
  'processOrderRefund',
  'createShiprocketOrder',
  'assignShiprocketAwb',
  'generateShiprocketLabel',
]);

const NOTIFICATION_MUTATING_OPS = new Set([
  'setAdminInventory',
  'acknowledgeAdminNotification',
]);

export async function runAdminOperation(request, response, next) {
  const operationName = request.params.operation;
  const operation = operations[operationName];

  if (!operation) {
    next(new ApiError(404, 'Admin operation not found.'));
    return;
  }

  try {
    const data = await operation(request);
    if (CATALOG_MUTATING_OPS.has(operationName)) {
      storeRealtimeHub.notifyCatalogChanged(db);
    }
    if (NOTIFICATION_MUTATING_OPS.has(operationName)) {
      storeRealtimeHub.notifyNotificationsChanged({ operation: operationName });
    }
    if (ORDER_MUTATING_OPS.has(operationName)) {
      const orderId = request.body?.orderId ?? data?.orderId;
      storeRealtimeHub.notifyOrdersChanged({ orderId });
      if (
        operationName === 'changeOrderStatus' &&
        ['rejected', 'cancelled', 'returned'].includes(request.body?.status)
      ) {
        storeRealtimeHub.notifyCatalogChanged(db);
        storeRealtimeHub.notifyNotificationsChanged({ orderId, status: request.body.status });
      }
      if (typeof orderId === 'string' && orderId) {
        db.collection('orders').doc(orderId).get().then(snap => {
          const cid = snap.exists ? snap.get('customerId') : null;
          if (cid) storeRealtimeHub.notifyCustomerOrdersChanged(cid, { orderId });
        }).catch(() => {});
      }
    }
    response.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function verifyAdminSession(request, response, next) {
  try {
    const uid = request.authenticatedUser.uid;

    await db.collection('adminAudit').add({
      uid,
      action: 'admin.session.verified',
      createdAt: FieldValue.serverTimestamp(),
    });

    response.json({ success: true, data: { uid } });
  } catch (error) {
    next(error);
  }
}
