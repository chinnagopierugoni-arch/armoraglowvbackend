
import { FieldValue } from '../functions/shared/firebaseAdmin.js';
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
  changeOrderStatus: request => updateOrderStatus(db, domainRequest(request)),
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
  'createShiprocketOrder',
  'assignShiprocketAwb',
  'generateShiprocketLabel',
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
    if (ORDER_MUTATING_OPS.has(operationName)) {
      const orderId = request.body?.orderId ?? data?.orderId;
      storeRealtimeHub.notifyOrdersChanged({ orderId });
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
