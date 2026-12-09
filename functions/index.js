import { initializeApp } from 'firebase-admin/app';
import { FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { createOrder, updateOrderStatus, addProduct } from './shop.js';
import { requireAdministrator } from './access.js';
import { DomainError } from './shared/domainError.js';
import {
  getAdminDashboard as loadAdminDashboard,
  getAdminCustomerDetail as loadAdminCustomerDetail,
  getAdminCustomerRecordDetail as loadAdminCustomerRecordDetail,
  getAdminEnquiryDetail as loadAdminEnquiryDetail,
  listAdminCategories as loadAdminCategories,
  listAdminCustomerRecords as loadAdminCustomerRecords,
  listAdminOrders as loadAdminOrders,
  listAdminProducts as loadAdminProducts,
  listAdminEnquiries as loadAdminEnquiries,
  saveAdminProduct as storeAdminProduct,
  saveAdminCategory as storeAdminCategory,
  setAdminInventory as storeAdminInventory,
  setAdminProductAvailability as storeAdminProductAvailability,
  setAdminEnquiryStatus as storeAdminEnquiryStatus,
  uploadAdminProductImage as storeAdminProductImage,
  listAdminCustomers as loadAdminCustomers,
  listAdminPayments as loadAdminPayments,
  listAdminCoupons as loadAdminCoupons,
  saveAdminCoupon as storeAdminCoupon,
  setAdminCouponStatus as storeAdminCouponStatus,
} from './admin.js';

initializeApp();
const db = getFirestore();
const auth = getAuth();
const bucketName = process.env.FIREBASE_STORAGE_BUCKET ??
  (process.env.FIREBASE_STORAGE_EMULATOR_HOST
    ? `${process.env.GCLOUD_PROJECT}.appspot.com`
    : 'aromaglowv-d2670.firebasestorage.app');
const bucket = getStorage().bucket(bucketName);

async function enforceAdminRateLimit(uid) {
  const ref = db.collection('adminRateLimits').doc(uid);
  const now = Date.now();
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const windowStartedAt = snapshot.get('windowStartedAt') ?? 0;
    const count = snapshot.get('count') ?? 0;
    if (now - windowStartedAt >= 60_000) {
      transaction.set(ref, { windowStartedAt: now, count: 1 });
      return;
    }
    if (count >= 120) throw new HttpsError('resource-exhausted', 'Too many administrator requests. Try again shortly.');
    transaction.update(ref, { count: count + 1 });
  });
}

function translateDomainError(error) {
  if (error instanceof DomainError) {
    throw new HttpsError(error.code, error.message);
  }
  throw error;
}

function call(handler) {
  return onCall(async request => {
    try {
      return await handler(request);
    } catch (error) {
      translateDomainError(error);
    }
  });
}

function adminCall(handler) {
  return call(async request => {
    const uid = requireAdministrator(request);
    await enforceAdminRateLimit(uid);
    return handler(request);
  });
}

export const placeOrder = call(request => createOrder(db, request));
export const acceptOrder = adminCall(request => updateOrderStatus(db, request, 'accepted'));
export const changeOrderStatus = adminCall(request => updateOrderStatus(db, request));
export const createProduct = adminCall(request => addProduct(db, request));
export const adminSession = adminCall(async request => {
  const uid = requireAdministrator(request);
  await db.collection('adminAudit').add({
    uid, action: 'admin.session.verified', createdAt: FieldValue.serverTimestamp(),
  });
  return { uid };
});
export const listAdminOrders = adminCall(request => loadAdminOrders(db, request));
export const getAdminDashboard = adminCall(request => loadAdminDashboard(db, request));
export const listAdminProducts = adminCall(request => loadAdminProducts(db, request));
export const listAdminCategories = adminCall(request => loadAdminCategories(db, request));
export const saveAdminCategory = adminCall(request => storeAdminCategory(db, request));
export const uploadAdminProductImage = adminCall(request => storeAdminProductImage(db, bucket, request));
export const saveAdminProduct = adminCall(request => storeAdminProduct(db, request));
export const setAdminProductAvailability = adminCall(request => storeAdminProductAvailability(db, request));
export const setAdminInventory = adminCall(request => storeAdminInventory(db, request));
export const listAdminCustomers = adminCall(request => loadAdminCustomers(db, auth, request));
export const getAdminCustomerDetail = adminCall(request => loadAdminCustomerDetail(db, auth, request));
export const listAdminCustomerRecords = adminCall(request => loadAdminCustomerRecords(db, request));
export const getAdminCustomerRecordDetail = adminCall(request => loadAdminCustomerRecordDetail(db, request));
export const listAdminEnquiries = adminCall(request => loadAdminEnquiries(db, request));
export const getAdminEnquiryDetail = adminCall(request => loadAdminEnquiryDetail(db, request));
export const setAdminEnquiryStatus = adminCall(request => storeAdminEnquiryStatus(db, request));
export const listAdminPayments = adminCall(request => loadAdminPayments(db, request));
export const listAdminCoupons = adminCall(request => loadAdminCoupons(db, request));
export const saveAdminCoupon = adminCall(request => storeAdminCoupon(db, request));
export const setAdminCouponStatus = adminCall(request => storeAdminCouponStatus(db, request));
