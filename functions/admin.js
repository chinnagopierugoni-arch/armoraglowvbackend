import { db } from '../config/firebase.js';
import { randomUUID } from 'node:crypto';
import { AggregateField, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { DomainError } from './shared/domainError.js';
import { requireAdministrator } from './access.js';
import {
  assignShiprocketAwb as submitShiprocketAwb,
  createShiprocketOrder as submitShiprocketOrder,
  generateShiprocketLabel as submitShiprocketLabel,
  listShiprocketPickupLocations,
} from '../services/shiprocket.js';

const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const couponCodePattern = /^[A-Z0-9_-]{3,32}$/;
const enquiryStatuses = new Set(['new', 'in_progress', 'resolved']);
const customerRecordIdPattern = /^[a-f0-9]{64}$/;
const lowStockThreshold = 5;
const shiprocketPickup = {
  name: 'virat nagar',
  postcode: '523002',
  city: 'Ongole',
  state: 'Andhra Pradesh',
};
const maximumParcelWeightKg = 100;
const maximumParcelDimensionCm = 300;

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  return value;
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  return value;
}

function text(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  return value.trim();
}

function positiveSafeShiprocketId(value) {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function validShiprocketLabelUrl(value) {
  if (
    typeof value !== 'string' ||
    value !== value.trim() ||
    value.length > 2048
  ) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !!url.hostname &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function orderSummary(snapshot) {
  const data = snapshot.data();
  return {
    id: snapshot.id,
    orderNumber: data.orderNumber ?? snapshot.id,
    status: data.status ?? 'unknown',
    paymentMethod: data.paymentMethod ?? 'unknown',
    paymentStatus: data.paymentStatus ?? 'unknown',
    paymentVerified: data.paymentVerified === true,
    totalPaise: Number.isSafeInteger(data.totalPaise) ? data.totalPaise : 0,
    createdAtMs: data.createdAt?.toMillis() ?? null,
    customerName: data.customerSnapshot?.name ?? '',
    customerEmail: data.customerSnapshot?.email ?? '',
  };
}

function normalizeIngredients(value) {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\n,;]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const clean = entry.trim().replace(/\s+/g, ' ').slice(0, 120);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 60) break;
  }
  return out;
}

function productData(snapshot) {
  const data = snapshot.data();
  return {
    id: snapshot.id,
    name: data.name ?? '',
    description: data.description ?? '',
    howToUse:
      typeof data.howToUse === 'string'
        ? data.howToUse
        : typeof data.directions === 'string'
          ? data.directions
          : '',
    ingredients: normalizeIngredients(data.ingredients),
    pricePaise: Number.isSafeInteger(data.pricePaise) ? data.pricePaise : 0,
    stock: Number.isInteger(data.stock) ? data.stock : 0,
    active: data.active === true,
    imageUrl: data.imageUrl ?? null,
    imagePublicId: data.imagePublicId ?? null,
    categoryId: data.categoryId ?? null,
    weightGrams:
      Number.isSafeInteger(data.weightGrams) && data.weightGrams > 0
        ? data.weightGrams
        : null,
  };
}

function enquiryData(snapshot) {
  const data = snapshot.data();
  return {
    id: snapshot.id,
    name: data.name ?? '',
    email: data.email ?? '',
    phone: data.phone ?? '',
    subject: data.subject ?? '',
    message: data.message ?? '',
    status: data.status ?? 'new',
    createdAtMs: data.createdAt?.toMillis() ?? null,
  };
}

function customerRecordData(snapshot) {
  const data = snapshot.data();
  return {
    id: snapshot.id,
    name: data.name ?? '',
    email: data.email ?? '',
    phone: data.phone ?? '',
    city: data.city ?? '',
    state: data.state ?? '',
    country: data.country ?? '',
    createdAtMs: data.createdAt?.toMillis() ?? null,
  };
}

function isConfirmedAdminOrder(data) {
  return !(data?.paymentMethod === 'cashfree' && data?.paymentStatus !== 'paid');
}

function adminOrderData(snapshot) {
  const data = snapshot.data();
  return {
    ...orderSummary(snapshot),
    paymentVerified: data.paymentVerified === true,
    subtotalPaise: Number.isSafeInteger(data.subtotalPaise) ? data.subtotalPaise : null,
    convenienceFeePaise: Number.isSafeInteger(data.convenienceFeePaise) ? data.convenienceFeePaise : 0,
    customerId: data.customerId ?? '',
    shippingAddress: data.shippingAddress ?? {},
    customerSnapshot: data.customerSnapshot ?? null,
    items: Array.isArray(data.items) ? data.items : [],
    tracking: data.tracking ?? null,
    history: Array.isArray(data.history) ? data.history : [],
    cancellationReason: data.cancellationReason ?? null,
    refundStatus: data.refundStatus ?? null,
    refundId: data.refundId ?? null,
    refundArn: data.refundArn ?? null,
    refundNote: data.refundNote ?? null,
    returnRequest: data.returnRequest ?? null,
  };
}

async function auditRead(db, uid, action, details = {}) {
  await db.collection('adminAudit').add({
    uid,
    action,
    ...details,
    createdAt: FieldValue.serverTimestamp(),
  });
}

export async function getAdminDashboard(db, request) {
  requireAdministrator(request);

  const products = db.collection('products');
  const orders = db.collection('orders');
  const profiles = db.collection('profiles');
  const enquiries = db.collection('enquiries');
  const customers = db.collection('customers');

  const [
    productCount,
    activeProductCount,
    orderCount,
    pendingOrderCount,
    profileCount,
    customerSubmissionCount,
    enquiryCount,
    revenue,
    recentOrders,
    recentEnquiries,
    lowStock,
    outOfStockAlerts,
    cashfreeOrdersSnap,
  ] = await Promise.all([
    products.count().get(),
    products.where('active', '==', true).count().get(),
    orders.count().get(),
    orders.where('status', '==', 'pending').count().get(),
    profiles.count().get(),
    customers.count().get(),
    enquiries.count().get(),
    orders
      .where('paymentStatus', '==', 'paid')
      .where('paymentVerified', '==', true)
      .aggregate({ totalPaise: AggregateField.sum('totalPaise') })
      .get(),
    orders.orderBy('createdAt', 'desc').limit(20).get(),
    enquiries.orderBy('createdAt', 'desc').limit(8).get(),
    products
      .where('active', '==', true)
      .where('stock', '<=', lowStockThreshold)
      .orderBy('stock', 'asc')
      .limit(8)
      .get(),
    products.where('stock', '<=', 0).limit(50).get().catch(() => ({ docs: [] })),
    orders.where('paymentMethod', '==', 'cashfree').limit(200).get().catch(() => ({ docs: [] })),
  ]);

  const outOfStockCount = outOfStockAlerts.docs.filter(doc => {
    const s = doc.get('stock');
    return Number.isInteger(s) && s <= 0;
  }).length;

  const unpaidCashfreeDocs = cashfreeOrdersSnap.docs.filter(doc => {
    const data = doc.data();
    return data?.paymentMethod === 'cashfree' && data?.paymentStatus !== 'paid';
  });
  const unpaidCashfreeCount = unpaidCashfreeDocs.length;
  const unpaidPendingCashfreeCount = unpaidCashfreeDocs.filter(
    doc => doc.data()?.status === 'pending',
  ).length;

  return {
    totalProducts: productCount.data().count,
    activeProducts: activeProductCount.data().count,
    totalOrders: Math.max(0, orderCount.data().count - unpaidCashfreeCount),
    pendingOrders: Math.max(0, pendingOrderCount.data().count - unpaidPendingCashfreeCount),
    totalCustomers:
      profileCount.data().count + customerSubmissionCount.data().count,
    totalEnquiries: enquiryCount.data().count,
    paidRevenuePaise: revenue.data().totalPaise ?? 0,
    recentOrders: recentOrders.docs
      .filter(doc => isConfirmedAdminOrder(doc.data()))
      .slice(0, 8)
      .map(orderSummary),
    recentEnquiries: recentEnquiries.docs.map(enquiryData),
    lowStockProducts: lowStock.docs.map(productData),
    lowStockThreshold,
    outOfStockCount,
  };
}

export async function listAdminProducts(db, request) {
  requireAdministrator(request);

  const snapshot = await db
    .collection('products')
    .orderBy('name')
    .limit(200)
    .get();

  return {
    data: snapshot.docs.map(productData),
    limit: 200,
  };
}

export async function listAdminCategories(db, request) {
  requireAdministrator(request);

  const snapshot = await db
    .collection('categories')
    .orderBy('name')
    .limit(200)
    .get();

  return {
    data: snapshot.docs.map(entry => ({
      id: entry.id,
      name: entry.get('name') ?? '',
      slug: entry.get('slug') ?? entry.id,
    })),
    limit: 200,
  };
}

export async function saveAdminCategory(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'category');

  const name = text(input.name, 80, 'category name');

  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  if (!slug || slug.length > 80) {
    throw new DomainError('invalid-argument', 'Check the category name.');
  }

  const ref = db.collection('categories').doc(slug);
  const batch = db.batch();

  batch.create(ref, {
    name,
    slug,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  batch.create(db.collection('adminAudit').doc(), {
    uid,
    action: 'category.created',
    categoryId: slug,
    createdAt: FieldValue.serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (error) {
    if (error?.code === 6 || error?.code === 'already-exists') {
      throw new DomainError(
        'already-exists',
        'A category with this name already exists.'
      );
    }
    throw error;
  }

  return { id: slug, name, slug };
}

export async function uploadAdminProductImage(db, bucket, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'product image');

  const extensions = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
  };

  const extension = extensions[input.contentType];

  if (
    !extension ||
    typeof input.base64 !== 'string' ||
    input.base64.length > 7_000_000 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      input.base64
    )
  ) {
    throw new DomainError(
      'invalid-argument',
      'Choose a JPEG, PNG, or WebP image up to 5 MB.'
    );
  }

  const bytes = Buffer.from(input.base64, 'base64');

  if (
    !bytes.length ||
    bytes.length > 5 * 1024 * 1024 ||
    bytes.toString('base64') !== input.base64
  ) {
    throw new DomainError(
      'invalid-argument',
      'Choose a JPEG, PNG, or WebP image up to 5 MB.'
    );
  }

  const validSignature =
    input.contentType === 'image/jpeg'
      ? bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
      : input.contentType === 'image/png'
        ? bytes
            .subarray(0, 8)
            .equals(
              Buffer.from([
                0x89, 0x50, 0x4e, 0x47,
                0x0d, 0x0a, 0x1a, 0x0a,
              ])
            )
        : bytes.length >= 12 &&
          bytes.toString('ascii', 0, 4) === 'RIFF' &&
          bytes.toString('ascii', 8, 12) === 'WEBP';

  if (!validSignature) {
    throw new DomainError(
      'invalid-argument',
      'The uploaded file does not match its image type.'
    );
  }

  const path = `product-images/${randomUUID()}.${extension}`;
  const token = randomUUID();

  await bucket.file(path).save(bytes, {
    resumable: false,
    metadata: {
      contentType: input.contentType,
      metadata: {
        firebaseStorageDownloadTokens: token,
      },
    },
  });

  const imageUrl =
    `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket.name)}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;

  await db.collection('adminAudit').add({
    uid,
    action: 'product.image_uploaded',
    imagePath: path,
    createdAt: FieldValue.serverTimestamp(),
  });

  return { path, imageUrl };
}

export async function saveAdminProduct(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'product');

  const id = input.id;

  if (id !== undefined && (typeof id !== 'string' || !idPattern.test(id))) {
    throw new DomainError('invalid-argument', 'Check the product ID.');
  }

  if (
    input.ingredients !== undefined &&
    !Array.isArray(input.ingredients) &&
    typeof input.ingredients !== 'string'
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the product ingredients.'
    );
  }

  if (typeof input.ingredients === 'string' && input.ingredients.length > 4000) {
    throw new DomainError(
      'invalid-argument',
      'Ingredients text must be 4,000 characters or fewer.'
    );
  }

  const hasIngredientsField = input.ingredients !== undefined;
  const ingredients = hasIngredientsField ? normalizeIngredients(input.ingredients) : undefined;

  if (input.howToUse !== undefined && typeof input.howToUse !== 'string') {
    throw new DomainError(
      'invalid-argument',
      'Check the how to use instructions.'
    );
  }

  if (typeof input.howToUse === 'string' && input.howToUse.length > 3000) {
    throw new DomainError(
      'invalid-argument',
      'How to use instructions must be 3,000 characters or fewer.'
    );
  }

  const hasHowToUseField = input.howToUse !== undefined;
  const howToUse = hasHowToUseField ? input.howToUse.trim() : undefined;

  const product = {
    name: text(input.name, 120, 'product name'),
    description:
      typeof input.description === 'string'
        ? input.description.trim()
        : '',
    pricePaise: integer(
      input.pricePaise,
      0,
      1000000000,
      'product price'
    ),
    weightGrams: integer(
      input.weightGrams,
      1,
      1000000,
      'product weight in grams'
    ),
    active: input.active === undefined ? true : input.active,
  };

  if (
    typeof input.description !== 'undefined' &&
    (typeof input.description !== 'string' || input.description.length > 2000)
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the product description.'
    );
  }

  if (typeof product.active !== 'boolean') {
    throw new DomainError('invalid-argument', 'Check the product status.');
  }

  if (
    typeof product.description !== 'string' ||
    product.description.length > 5000
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the product description.'
    );
  }

  const categoryId = input.categoryId ?? null;

  if (
    categoryId !== null &&
    (typeof categoryId !== 'string' || !idPattern.test(categoryId))
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the product category.'
    );
  }

  if (
    categoryId &&
    !(await db.collection('categories').doc(categoryId).get()).exists
  ) {
    throw new DomainError('not-found', 'Product category not found.');
  }

  const imageUrl = input.imageUrl ?? null;
  const imagePublicId = input.imagePublicId ?? null;

  if (imageUrl !== null) {
    if (typeof imageUrl !== 'string' || imageUrl.length > 2048) {
      throw new DomainError(
        'invalid-argument',
        'Check the product image URL.'
      );
    }

    try {
      if (new URL(imageUrl).protocol !== 'https:') {
        throw new Error('insecure');
      }
    } catch {
      throw new DomainError(
        'invalid-argument',
        'Product images must use a secure HTTPS URL.'
      );
    }
  }

  if (
    imagePublicId !== null &&
    (
      typeof imagePublicId !== 'string' ||
      !/^aromaglow\/products\/[a-f0-9-]{36}$/.test(imagePublicId)
    )
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the product image reference.'
    );
  }

  const collection = db.collection('products');
  const ref = id ? collection.doc(id) : collection.doc();
  const current = id ? await ref.get() : null;

  if (current && !current.exists) {
    throw new DomainError('not-found', 'Product not found.');
  }

  const batch = db.batch();
  const initialStock = current
    ? null
    : integer(input.stock ?? 0, 0, 1000000, 'product stock');

  batch.set(
    ref,
    {
      ...product,
      ...(hasHowToUseField
        ? { howToUse, directions: howToUse }
        : current
          ? {}
          : { howToUse: '', directions: '' }),
      ...(hasIngredientsField
        ? { ingredients }
        : current
          ? {}
          : { ingredients: [] }),
      categoryId,
      imageUrl,
      imagePublicId,
      ...(current
        ? {}
        : {
            stock: initialStock,
            createdAt: FieldValue.serverTimestamp(),
          }),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  if (!current && initialStock === 0) {
    batch.set(db.collection('adminNotifications').doc(`out_of_stock_${ref.id}`), {
      type: 'out_of_stock',
      severity: 'critical',
      productId: ref.id,
      productName: product.name,
      stock: 0,
      message: `${product.name} was added with 0 units in stock.`,
      resolved: false,
      acknowledged: false,
      triggeredAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  batch.create(db.collection('adminAudit').doc(), {
    uid,
    action: current ? 'product.updated' : 'product.created',
    productId: ref.id,
    imagePublicId,
    weightGrams: product.weightGrams,
    createdAt: FieldValue.serverTimestamp(),
  });

  await batch.commit();

  return { id: ref.id };
}

export async function setAdminProductAvailability(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'product status');

  if (
    typeof input.productId !== 'string' ||
    !idPattern.test(input.productId) ||
    typeof input.active !== 'boolean'
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the product and availability.'
    );
  }

  const ref = db.collection('products').doc(input.productId);
  const audit = db.collection('adminAudit').doc();

  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Product not found.');
    }

    transaction.update(ref, {
      active: input.active,
      updatedAt: FieldValue.serverTimestamp(),
    });

    transaction.create(audit, {
      uid,
      action: input.active ? 'product.activated' : 'product.archived',
      productId: input.productId,
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  return {
    productId: input.productId,
    active: input.active,
  };
}

export async function setAdminInventory(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'inventory update');

  if (
    typeof input.productId !== 'string' ||
    !idPattern.test(input.productId)
  ) {
    throw new DomainError('invalid-argument', 'Check the product ID.');
  }

  const stock = integer(input.stock, 0, 1000000, 'stock');
  const product = db.collection('products').doc(input.productId);
  const notifRef = db.collection('adminNotifications').doc(`out_of_stock_${input.productId}`);
  const audit = db.collection('adminAudit').doc();

  await db.runTransaction(async transaction => {
    const [snapshot, notifSnap] = await Promise.all([
      transaction.get(product),
      transaction.get(notifRef),
    ]);

    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Product not found.');
    }

    const previousStock = snapshot.get('stock');
    const productName = snapshot.get('name') ?? 'Product';

    transaction.update(product, {
      stock,
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (stock === 0) {
      const alertDoc = {
        type: 'out_of_stock',
        severity: 'critical',
        productId: input.productId,
        productName,
        stock: 0,
        message: `${productName} is out of stock (0 units remaining).`,
        resolved: false,
        acknowledged: false,
        triggeredAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (notifSnap?.exists) {
        transaction.update(notifRef, alertDoc);
      } else {
        transaction.create(notifRef, alertDoc);
      }
    } else if (notifSnap?.exists && notifSnap.get('resolved') !== true) {
      transaction.update(notifRef, {
        resolved: true,
        stock,
        resolvedReason: 'Restocked by administrator.',
        resolvedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    transaction.create(audit, {
      uid,
      action: 'inventory.stock_set',
      productId: input.productId,
      previousStock: Number.isInteger(previousStock)
        ? previousStock
        : null,
      stock,
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  return {
    productId: input.productId,
    stock,
  };
}

function toMs(value) {
  if (!value) return null;
  if (typeof value?.toMillis === 'function') {
    try { return value.toMillis(); } catch { return null; }
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export async function listAdminNotifications(db, request) {
  requireAdministrator(request);

  const [notifSnap, zeroStockSnap] = await Promise.all([
    db.collection('adminNotifications').limit(100).get().catch(() => ({ docs: [] })),
    db.collection('products').where('stock', '<=', 0).limit(50).get().catch(() => ({ docs: [] })),
  ]);

  const byId = new Map();
  for (const doc of notifSnap.docs) {
    const data = doc.data() ?? {};
    byId.set(doc.id, {
      id: doc.id,
      type: data.type ?? 'out_of_stock',
      severity: data.severity ?? 'critical',
      productId: data.productId ?? doc.id.replace(/^out_of_stock_/, ''),
      productName: data.productName ?? 'Product',
      stock: Number.isInteger(data.stock) ? data.stock : 0,
      purchasedQuantity: Number.isInteger(data.purchasedQuantity) ? data.purchasedQuantity : null,
      orderId: data.orderId ?? null,
      orderNumber: data.orderNumber ?? null,
      customerName: data.customerName ?? null,
      message: data.message ?? `${data.productName ?? 'Product'} is out of stock.`,
      resolved: data.resolved === true,
      acknowledged: data.acknowledged === true,
      resolvedReason: data.resolvedReason ?? null,
      triggeredAtMs: toMs(data.triggeredAt),
      updatedAtMs: toMs(data.updatedAt) ?? toMs(data.triggeredAt),
    });
  }

  // Ensure any active or existing product currently at <= 0 stock appears immediately as an alert.
  for (const doc of zeroStockSnap.docs) {
    const prod = doc.data() ?? {};
    const stock = Number.isInteger(prod.stock) ? prod.stock : 0;
    if (stock > 0) continue;
    const notifId = `out_of_stock_${doc.id}`;
    const existing = byId.get(notifId);
    if (!existing) {
      byId.set(notifId, {
        id: notifId,
        type: 'out_of_stock',
        severity: 'critical',
        productId: doc.id,
        productName: prod.name ?? 'Product',
        stock,
        purchasedQuantity: null,
        orderId: null,
        orderNumber: null,
        customerName: null,
        message: `${prod.name ?? 'Product'} is out of stock (0 units remaining).`,
        resolved: false,
        acknowledged: false,
        resolvedReason: null,
        triggeredAtMs: toMs(prod.updatedAt) ?? Date.now(),
        updatedAtMs: toMs(prod.updatedAt) ?? Date.now(),
      });
    } else if (existing.resolved) {
      // Stock is still 0, keep alert active.
      byId.set(notifId, {
        ...existing,
        stock,
        resolved: false,
      });
    }
  }

  const notifications = [...byId.values()].sort((a, b) => {
    if (a.resolved !== b.resolved) return a.resolved ? 1 : -1;
    return (b.updatedAtMs ?? b.triggeredAtMs ?? 0) - (a.updatedAtMs ?? a.triggeredAtMs ?? 0);
  });

  const unresolvedCount = notifications.filter(n => !n.resolved).length;
  const unacknowledgedCount = notifications.filter(n => !n.resolved && !n.acknowledged).length;

  return {
    notifications,
    unresolvedCount,
    unacknowledgedCount,
  };
}

export async function acknowledgeAdminNotification(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'notification acknowledgement');
  const notificationId = text(input.notificationId, 120, 'notification ID');
  if (!idPattern.test(notificationId)) {
    throw new DomainError('invalid-argument', 'Invalid notification ID.');
  }

  const ref = db.collection('adminNotifications').doc(notificationId);
  const snap = await ref.get();
  if (snap.exists) {
    await ref.update({
      acknowledged: true,
      acknowledgedBy: uid,
      acknowledgedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  } else if (notificationId.startsWith('out_of_stock_')) {
    const productId = notificationId.slice('out_of_stock_'.length);
    const prodSnap = await db.collection('products').doc(productId).get().catch(() => null);
    const productName = prodSnap?.exists ? (prodSnap.get('name') ?? 'Product') : 'Product';
    const stock = prodSnap?.exists && Number.isInteger(prodSnap.get('stock')) ? prodSnap.get('stock') : 0;
    await ref.set({
      type: 'out_of_stock',
      severity: 'critical',
      productId,
      productName,
      stock,
      message: `${productName} is out of stock (0 units remaining).`,
      resolved: stock > 0,
      acknowledged: true,
      acknowledgedBy: uid,
      acknowledgedAt: FieldValue.serverTimestamp(),
      triggeredAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  } else {
    throw new DomainError('not-found', 'Notification not found.');
  }

  return { notificationId, acknowledged: true };
}

export async function listAdminCustomers(db, auth, request) {
  requireAdministrator(request);

  const pageToken = request.data?.pageToken;

  if (
    pageToken !== undefined &&
    (typeof pageToken !== 'string' || pageToken.length > 4096)
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the customer page token.'
    );
  }

  const page = await auth.listUsers(100, pageToken || undefined);
  const allowedAdmin = process.env.AUTHORIZED_ADMIN_EMAIL
    ?.trim()
    .toLowerCase();

  const customers = page.users.filter(
    user => !allowedAdmin || user.email?.toLowerCase() !== allowedAdmin
  );

  const snapshots = customers.length
    ? await db.getAll(
        ...customers.map(user =>
          db.collection('profiles').doc(user.uid)
        )
      )
    : [];

  return {
    data: customers.map((user, index) => {
      const profile = snapshots[index]?.data() ?? {};

      return {
        uid: user.uid,
        name: typeof profile.name === 'string' ? profile.name : '',
        email: user.email ?? '',
        phone:
          typeof profile.phone === 'string' && profile.phone
            ? profile.phone
            : user.phoneNumber ?? '',
        createdAt: user.metadata.creationTime ?? null,
        disabled: user.disabled,
      };
    }),
    nextPageToken: page.pageToken ?? null,
  };
}

export async function listAdminCustomerRecords(db, request) {
  const uid = requireAdministrator(request);
  const page = request.data?.page ?? 1;

  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
    throw new DomainError(
      'invalid-argument',
      'Check the customer page.'
    );
  }

  const customers = db.collection('customers');

  const [snapshot, count] = await Promise.all([
    customers
      .orderBy('createdAt', 'desc')
      .offset((page - 1) * 100)
      .limit(100)
      .get(),
    customers.count().get(),
  ]);

  await auditRead(db, uid, 'customer.submissions_listed', { page });

  return {
    data: snapshot.docs.map(customerRecordData),
    page,
    pageSize: 100,
    total: count.data().count,
  };
}

export async function getAdminCustomerDetail(db, auth, request) {
  const uid = requireAdministrator(request);
  const customerUid = request.data?.uid;

  if (
    typeof customerUid !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(customerUid)
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the customer account ID.'
    );
  }

  let user;

  try {
    user = await auth.getUser(customerUid);
  } catch (error) {
    if (error?.code === 'auth/user-not-found') {
      throw new DomainError(
        'not-found',
        'Customer account not found.'
      );
    }
    throw error;
  }

  const allowedAdmin = process.env.AUTHORIZED_ADMIN_EMAIL
    ?.trim()
    .toLowerCase();

  if (user.email?.toLowerCase() === allowedAdmin) {
    throw new DomainError(
      'not-found',
      'Customer account not found.'
    );
  }

  const profileRef = db.collection('profiles').doc(customerUid);

  const [profile, addresses, orders] = await Promise.all([
    profileRef.get(),
    profileRef.collection('addresses').get(),
    db
      .collection('orders')
      .where('customerId', '==', customerUid)
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get(),
  ]);

  await auditRead(db, uid, 'customer.account_viewed', { customerUid });

  return {
    customer: {
      uid: user.uid,
      name: profile.get('name') ?? '',
      email: user.email ?? '',
      phone: profile.get('phone') || user.phoneNumber || '',
      createdAt: user.metadata.creationTime ?? null,
      disabled: user.disabled,
    },
    addresses: addresses.docs.map(entry => ({
      id: entry.id,
      ...entry.data(),
    })),
    orders: orders.docs.map(adminOrderData),
  };
}

export async function getAdminCustomerRecordDetail(db, request) {
  const uid = requireAdministrator(request);
  const recordId = request.data?.recordId;

  if (
    typeof recordId !== 'string' ||
    !customerRecordIdPattern.test(recordId)
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the customer record ID.'
    );
  }

  const snapshot = await db.collection('customers').doc(recordId).get();

  if (!snapshot.exists) {
    throw new DomainError('not-found', 'Customer record not found.');
  }

  const customer = customerRecordData(snapshot);

  const orders = customer.email
    ? await db
        .collection('orders')
        .where('customerSnapshot.email', '==', customer.email)
        .orderBy('createdAt', 'desc')
        .limit(50)
        .get()
    : { docs: [] };

  await auditRead(db, uid, 'customer.submission_viewed', {
    customerRecordId: recordId,
  });

  return {
    customer,
    orders: orders.docs.map(adminOrderData),
  };
}

export async function listAdminEnquiries(db, request) {
  const uid = requireAdministrator(request);
  const input = request.data ?? {};
  const page = input.page ?? 1;
  const status = input.status ?? 'all';

  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 10000 ||
    (status !== 'all' && !enquiryStatuses.has(status))
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the enquiry filter.'
    );
  }

  let query = db.collection('enquiries');

  if (status !== 'all') {
    query = query.where('status', '==', status);
  }

  const ordered = query.orderBy('createdAt', 'desc');

  const [snapshot, count] = await Promise.all([
    ordered.offset((page - 1) * 100).limit(100).get(),
    query.count().get(),
  ]);

  await auditRead(db, uid, 'enquiry.listed', { status, page });

  return {
    data: snapshot.docs.map(enquiryData),
    page,
    pageSize: 100,
    total: count.data().count,
  };
}

export async function getAdminEnquiryDetail(db, request) {
  const uid = requireAdministrator(request);
  const enquiryId = request.data?.enquiryId;

  if (typeof enquiryId !== 'string' || !idPattern.test(enquiryId)) {
    throw new DomainError(
      'invalid-argument',
      'Check the enquiry ID.'
    );
  }

  const snapshot = await db.collection('enquiries').doc(enquiryId).get();

  if (!snapshot.exists) {
    throw new DomainError('not-found', 'Enquiry not found.');
  }

  await auditRead(db, uid, 'enquiry.viewed', { enquiryId });

  return enquiryData(snapshot);
}

export async function setAdminEnquiryStatus(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'enquiry status');

  if (
    typeof input.enquiryId !== 'string' ||
    !idPattern.test(input.enquiryId) ||
    !enquiryStatuses.has(input.status)
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the enquiry status.'
    );
  }

  const ref = db.collection('enquiries').doc(input.enquiryId);
  const audit = db.collection('adminAudit').doc();

  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Enquiry not found.');
    }

    const previous = snapshot.get('status') ?? 'new';

    transaction.update(ref, {
      status: input.status,
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (previous !== input.status) {
      transaction.create(audit, {
        uid,
        action: 'enquiry.status_changed',
        enquiryId: input.enquiryId,
        previous,
        status: input.status,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  });

  return {
    enquiryId: input.enquiryId,
    status: input.status,
  };
}

export async function listAdminPayments(db, request) {
  requireAdministrator(request);

  const snapshot = await db
    .collection('orders')
    .orderBy('createdAt', 'desc')
    .limit(100)
    .get();

  return {
    data: snapshot.docs.filter(doc => isConfirmedAdminOrder(doc.data())).map(orderSummary),
    limit: 100,
    source: 'orders',
  };
}

export async function listAdminOrders(db, request) {
  requireAdministrator(request);

  const snapshot = await db
    .collection('orders')
    .orderBy('createdAt', 'desc')
    .limit(50)
    .get();

  const orders = snapshot.docs
    .filter(doc => isConfirmedAdminOrder(doc.data()))
    .map(adminOrderData);

  const productIds = [
    ...new Set(
      orders.flatMap(order =>
        order.items
          .filter(
            item =>
              !Number.isSafeInteger(item.weightGrams) ||
              item.weightGrams <= 0
          )
          .map(item => item.productId)
          .filter(id => typeof id === 'string' && id.length > 0)
      )
    ),
  ];

  const productSnapshots = await Promise.all(
    productIds.map(id => db.collection('products').doc(id).get())
  );

  const productWeights = new Map();

  productSnapshots.forEach(productSnapshot => {
    if (!productSnapshot.exists) return;

    const weightGrams = productSnapshot.data()?.weightGrams;

    if (Number.isSafeInteger(weightGrams) && weightGrams > 0) {
      productWeights.set(productSnapshot.id, weightGrams);
    }
  });

  return orders.map(order => ({
    ...order,
    items: order.items.map(item => {
      const hasSnapshotWeight =
        Number.isSafeInteger(item.weightGrams) && item.weightGrams > 0;

      return {
        ...item,
        weightGrams: hasSnapshotWeight
          ? item.weightGrams
          : productWeights.get(item.productId) ?? null,
      };
    }),
  }));
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

function optionalText(value, max, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  const normalized = value.trim();
  if (normalized.length > max) {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  return normalized;
}

function splitCustomerName(value, label) {
  const parts = text(value, 120, label).split(/\s+/);
  return {
    first: parts[0],
    last: parts.slice(1).join(' '),
  };
}

function indianPhone(value, label) {
  const digits = text(value, 16, label).replace(/\D/g, '');
  const localNumber =
    digits.length === 12 && digits.startsWith('91')
      ? digits.slice(2)
      : digits.length === 11 && digits.startsWith('0')
        ? digits.slice(1)
        : digits;
  if (!/^[6-9]\d{9}$/.test(localNumber)) {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  return { number: Number(localNumber), isdCode: '+91' };
}

function parcelMeasurement(value, min, max, label) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= min ||
    value > max
  ) {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  return value;
}

function shiprocketOrderPayload(order, parcel) {
  if (order.status !== 'packed') {
    throw new DomainError(
      'failed-precondition',
      'Only packed orders can be created in Shiprocket.',
    );
  }

  const cod = order.paymentMethod === 'cod';
  if (cod) {
    if (order.paymentStatus !== 'pending') {
      throw new DomainError(
        'failed-precondition',
        'COD orders must have a pending payment status.',
      );
    }
  } else if (
    order.paymentMethod !== 'cashfree' ||
    order.paymentStatus !== 'paid' ||
    order.paymentVerified !== true
  ) {
    throw new DomainError(
      'failed-precondition',
      'Prepaid orders require verified payment before Shiprocket order creation.',
    );
  }

  const orderNumber = text(order.orderNumber, 50, 'order number');
  if (!/^[a-zA-Z0-9_-]+$/.test(orderNumber)) {
    throw new DomainError('failed-precondition', 'The order number is invalid.');
  }

  const createdAt = order.createdAt?.toDate?.();
  if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) {
    throw new DomainError('failed-precondition', 'The order creation date is unavailable.');
  }

  const customer = record(order.customerSnapshot, 'customer details');
  const address = record(order.shippingAddress, 'shipping address');
  const customerName = splitCustomerName(customer.name, 'customer name');
  const recipientName = splitCustomerName(address.name, 'recipient name');
  const email = text(customer.email, 254, 'customer email');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new DomainError('failed-precondition', 'The saved customer email is invalid.');
  }

  const house = text(address.house, 80, 'house or flat number');
  const street = text(address.line, 240, 'street address');
  const addressLine1 = `${house}, ${street}`;
  const addressLine2 = [
    optionalText(address.area, 120, 'area'),
    optionalText(address.landmark, 120, 'landmark'),
    text(address.district, 120, 'district'),
  ].filter(Boolean).join(', ');
  const city = text(address.city, 30, 'city');
  const state = text(address.state, 120, 'state');
  const country = text(address.country, 80, 'country');
  const postcode = text(address.postal, 6, 'delivery PIN code');

  if (
    country.toLowerCase() !== 'india' ||
    !/^[1-9]\d{5}$/.test(postcode)
  ) {
    throw new DomainError('failed-precondition', 'The saved shipping address is invalid.');
  }

  const items = order.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    throw new DomainError('failed-precondition', 'The order has no valid products.');
  }

  let itemsTotalPaise = 0;
  const orderItems = items.map(item => {
    const productId = text(item.productId, 100, 'product ID');
    if (!idPattern.test(productId)) {
      throw new DomainError('failed-precondition', 'The order contains an invalid product ID.');
    }
    const quantity = integer(item.quantity, 1, 99, 'product quantity');
    const unitPricePaise = integer(
      item.unitPricePaise,
      0,
      1000000000,
      'product price',
    );
    itemsTotalPaise += quantity * unitPricePaise;

    return {
      name: text(item.name, 120, 'product name'),
      sku: productId,
      units: quantity,
      selling_price: unitPricePaise / 100,
    };
  });

  const totalPaise = integer(
    order.totalPaise,
    1,
    Number.MAX_SAFE_INTEGER,
    'order total',
  );
  if (!Number.isSafeInteger(itemsTotalPaise) || itemsTotalPaise !== totalPaise) {
    throw new DomainError('failed-precondition', 'The stored order total does not match its products.');
  }

  const totalRupees = totalPaise / 100;
  const codAmountRupees = cod ? totalRupees : 0;
  const customerPhone = indianPhone(customer.phone, 'customer phone');
  const recipientPhone = indianPhone(address.phone, 'delivery phone');

  return {
    order_id: orderNumber,
    order_date: createdAt.toISOString().slice(0, 10),
    pickup_location: shiprocketPickup.name,
    billing_customer_name: customerName.first,
    billing_last_name: customerName.last,
    billing_address: addressLine1,
    billing_address_2: addressLine2,
    billing_city: city,
    billing_pincode: Number(postcode),
    billing_state: state,
    billing_country: country,
    billing_email: email,
    billing_isd_code: customerPhone.isdCode,
    billing_phone: customerPhone.number,
    shipping_is_billing: false,
    shipping_customer_name: recipientName.first,
    shipping_last_name: recipientName.last,
    shipping_address: addressLine1,
    shipping_address_2: addressLine2,
    shipping_city: city,
    shipping_pincode: Number(postcode),
    shipping_country: country,
    shipping_state: state,
    shipping_email: email,
    shipping_phone: recipientPhone.number,
    order_items: orderItems,
    payment_method: cod ? 'COD' : 'Prepaid',
    shipping_charges: 0,
    giftwrap_charges: 0,
    transaction_charges: 0,
    total_discount: 0,
    sub_total: cod ? codAmountRupees : totalRupees,
    length: parcel.lengthCm,
    breadth: parcel.breadthCm,
    height: parcel.heightCm,
    weight: parcel.weightKg,
  };
}

function hasVerifiedPickupLocation(locations) {
  if (!Array.isArray(locations)) return false;

  return locations.some(location =>
    typeof location?.name === 'string' &&
    location.name.trim().toLowerCase() === shiprocketPickup.name &&
    String(location.postcode ?? '').trim() === shiprocketPickup.postcode &&
    typeof location.city === 'string' &&
    location.city.trim().toLowerCase() === shiprocketPickup.city.toLowerCase() &&
    typeof location.state === 'string' &&
    location.state.trim().toLowerCase() === shiprocketPickup.state.toLowerCase() &&
    (location.active === true || location.active === 1 || location.active === '1')
  );
}

async function updateShiprocketOrderCreationState(
  db,
  orderRef,
  attemptId,
  uid,
  state,
  auditAction,
) {
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Order not found.');
    }

    const tracking = objectValue(snapshot.get('tracking'));
    const shiprocket = objectValue(tracking.shiprocket);
    if (shiprocket.orderCreationAttemptId !== attemptId) {
      throw new DomainError(
        'failed-precondition',
        'Shiprocket booking state changed; do not retry automatically.',
      );
    }

    transaction.update(orderRef, {
      tracking: {
        ...tracking,
        shiprocket: { ...shiprocket, ...state },
      },
    });
    transaction.create(db.collection('adminAudit').doc(), {
      action: auditAction,
      uid,
      orderId: orderRef.id,
      attemptId,
      createdAt: FieldValue.serverTimestamp(),
      ...(state.orderCreationStatus === 'created'
        ? {
            shiprocketOrderId: state.shiprocketOrderId,
            shipmentId: state.shipmentId,
          }
        : {
            outcome: state.orderCreationStatus,
          }),
    });
  });
}

async function updateShiprocketAwbAssignmentState(
  db,
  orderRef,
  attemptId,
  uid,
  state,
  auditAction,
) {
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Order not found.');
    }

    const tracking = objectValue(snapshot.get('tracking'));
    const shiprocket = objectValue(tracking.shiprocket);
    if (shiprocket.awbAssignmentAttemptId !== attemptId) {
      throw new DomainError(
        'failed-precondition',
        'Shiprocket AWB assignment state changed; do not retry automatically.',
      );
    }

    transaction.update(orderRef, {
      tracking: {
        ...tracking,
        shiprocket: { ...shiprocket, ...state },
      },
    });
    transaction.create(db.collection('adminAudit').doc(), {
      action: auditAction,
      uid,
      orderId: orderRef.id,
      attemptId,
      createdAt: FieldValue.serverTimestamp(),
      ...(state.awbAssignmentStatus === 'assigned'
        ? {
            shipmentId: state.shipmentId,
            awbCode: state.awbCode,
          }
        : {
            outcome: state.awbAssignmentStatus,
          }),
    });
  });
}

async function updateShiprocketLabelGenerationState(
  db,
  orderRef,
  attemptId,
  uid,
  state,
  auditAction,
) {
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Order not found.');
    }

    const tracking = objectValue(snapshot.get('tracking'));
    const shiprocket = objectValue(tracking.shiprocket);
    if (shiprocket.labelGenerationAttemptId !== attemptId) {
      throw new DomainError(
        'failed-precondition',
        'Shiprocket label state changed; do not retry automatically.',
      );
    }

    transaction.update(orderRef, {
      tracking: {
        ...tracking,
        shiprocket: { ...shiprocket, ...state },
      },
    });
    transaction.create(db.collection('adminAudit').doc(), {
      action: auditAction,
      uid,
      orderId: orderRef.id,
      attemptId,
      createdAt: FieldValue.serverTimestamp(),
      ...(state.labelGenerationStatus === 'generated'
        ? {
            shipmentId: state.shipmentId,
            labelUrl: state.labelUrl,
          }
        : {
            outcome: state.labelGenerationStatus,
          }),
    });
  });
}

export async function createShiprocketOrderForAdmin(
  db,
  request,
  {
    getPickupLocations = listShiprocketPickupLocations,
    createRemoteOrder = submitShiprocketOrder,
  } = {},
) {
  const uid = requireAdministrator(request);
  const input = record(request.data ?? {}, 'Shiprocket order request');
  const orderId = text(input.orderId, 64, 'order ID');
  if (!/^[a-f0-9]{64}$/.test(orderId)) {
    throw new DomainError('invalid-argument', 'Invalid order.');
  }
  if (
    input.retryFailedBooking !== undefined &&
    typeof input.retryFailedBooking !== 'boolean'
  ) {
    throw new DomainError('invalid-argument', 'Check the retry confirmation.');
  }

  const parcel = {
    weightKg: parcelMeasurement(
      input.weightKg,
      0,
      maximumParcelWeightKg,
      'actual parcel weight in kilograms',
    ),
    lengthCm: parcelMeasurement(
      input.lengthCm,
      0.5,
      maximumParcelDimensionCm,
      'parcel length in centimeters',
    ),
    breadthCm: parcelMeasurement(
      input.breadthCm,
      0.5,
      maximumParcelDimensionCm,
      'parcel breadth in centimeters',
    ),
    heightCm: parcelMeasurement(
      input.heightCm,
      0.5,
      maximumParcelDimensionCm,
      'parcel height in centimeters',
    ),
  };

  const pickupLocations = await getPickupLocations();
  if (!hasVerifiedPickupLocation(pickupLocations)) {
    throw new DomainError(
      'failed-precondition',
      'The verified Shiprocket pickup location is missing or inactive.',
    );
  }

  const orderRef = db.collection('orders').doc(orderId);
  const attemptId = randomUUID();
  const startedAt = new Date().toISOString();
  const payload = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Order not found.');
    }

    const order = snapshot.data();
    const tracking = objectValue(order.tracking);
    const shiprocket = objectValue(tracking.shiprocket);
    const bookingStatus = shiprocket.orderCreationStatus;

    if (
      shiprocket.shiprocketOrderId ||
      shiprocket.shipmentId ||
      shiprocket.awbCode ||
      bookingStatus === 'created' ||
      bookingStatus === 'in_progress' ||
      bookingStatus === 'outcome_unknown'
    ) {
      throw new DomainError(
        'failed-precondition',
        'A Shiprocket booking already exists or is awaiting reconciliation.',
      );
    }
    if (
      bookingStatus === 'failed_retryable' &&
      input.retryFailedBooking !== true
    ) {
      throw new DomainError(
        'failed-precondition',
        'Confirm a deliberate retry after reviewing the rejected Shiprocket request.',
      );
    }
    if (
      bookingStatus !== undefined &&
      bookingStatus !== null &&
      bookingStatus !== 'failed_retryable'
    ) {
      throw new DomainError(
        'failed-precondition',
        'The Shiprocket booking state is not safe to retry.',
      );
    }
    if (input.retryFailedBooking === true && bookingStatus !== 'failed_retryable') {
      throw new DomainError(
        'failed-precondition',
        'Only a confirmed Shiprocket rejection can be retried.',
      );
    }

    const orderPayload = shiprocketOrderPayload(order, parcel);
    transaction.update(orderRef, {
      tracking: {
        ...tracking,
        shiprocket: {
          ...shiprocket,
          orderCreationStatus: 'in_progress',
          orderCreationAttemptId: attemptId,
          orderCreationStartedAt: startedAt,
          orderCreationFailureCode: null,
          parcel,
        },
      },
    });
    transaction.create(db.collection('adminAudit').doc(), {
      action: 'shiprocket.order_creation_started',
      uid,
      orderId,
      attemptId,
      createdAt: FieldValue.serverTimestamp(),
    });
    return orderPayload;
  });

  let response;
  let identifiers;
  try {
    response = await createRemoteOrder(payload);
    const shiprocketOrderId = response?.order_id;
    const shipmentId = response?.shipment_id;
    const validIdentifier = value =>
      (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
      (typeof value === 'string' && /^\d{1,20}$/.test(value));

    if (!validIdentifier(shiprocketOrderId) || !validIdentifier(shipmentId)) {
      const error = new Error('Shiprocket returned an incomplete order response.');
      error.bookingOutcome = 'unknown';
      throw error;
    }
    identifiers = {
      shiprocketOrderId: String(shiprocketOrderId),
      shipmentId: String(shipmentId),
    };
  } catch (error) {
    const definitelyNotCreated = error?.bookingOutcome === 'not_created';
    const orderCreationStatus = definitelyNotCreated
      ? 'failed_retryable'
      : 'outcome_unknown';
    await updateShiprocketOrderCreationState(
      db,
      orderRef,
      attemptId,
      uid,
      {
        orderCreationStatus,
        orderCreationFailureCode: definitelyNotCreated
          ? 'shiprocket_rejected'
          : 'creation_unconfirmed',
        orderCreationFailedAt: new Date().toISOString(),
      },
      'shiprocket.order_creation_failed',
    );

    throw new DomainError(
      'failed-precondition',
      definitelyNotCreated
        ? 'Shiprocket rejected order creation. Review the order before explicitly retrying.'
        : 'Shiprocket order creation outcome is unknown. Reconcile Shiprocket before retrying.',
    );
  }

  await updateShiprocketOrderCreationState(
    db,
    orderRef,
    attemptId,
    uid,
    {
      ...identifiers,
      orderCreationStatus: 'created',
      orderCreationCompletedAt: new Date().toISOString(),
      orderCreationFailureCode: null,
    },
    'shiprocket.order_creation_completed',
  );

  return {
    orderId,
    ...identifiers,
    orderCreationStatus: 'created',
  };
}

export async function assignShiprocketAwbForAdmin(
  db,
  request,
  { assignRemoteAwb = submitShiprocketAwb } = {},
) {
  const uid = requireAdministrator(request);
  const input = record(request.data ?? {}, 'Shiprocket AWB assignment request');
  const orderId = text(input.orderId, 64, 'order ID');
  if (!/^[a-f0-9]{64}$/.test(orderId)) {
    throw new DomainError('invalid-argument', 'Invalid order.');
  }
  if (
    Object.prototype.hasOwnProperty.call(input, 'shipmentId') ||
    Object.prototype.hasOwnProperty.call(input, 'shipment_id')
  ) {
    throw new DomainError(
      'invalid-argument',
      'Shipment ID must come from the saved Shiprocket booking.',
    );
  }
  if (
    input.retryFailedAwbAssignment !== undefined &&
    typeof input.retryFailedAwbAssignment !== 'boolean'
  ) {
    throw new DomainError('invalid-argument', 'Check the AWB retry confirmation.');
  }

  const orderRef = db.collection('orders').doc(orderId);
  const attemptId = randomUUID();
  const startedAt = new Date().toISOString();
  const assignment = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Order not found.');
    }

    const order = snapshot.data();
    if (order.status !== 'packed') {
      throw new DomainError(
        'failed-precondition',
        'Only packed orders can have a Shiprocket AWB assigned.',
      );
    }

    const tracking = objectValue(order.tracking);
    const shiprocket = objectValue(tracking.shiprocket);
    if (shiprocket.orderCreationStatus !== 'created') {
      throw new DomainError(
        'failed-precondition',
        'Create the Shiprocket order before assigning an AWB.',
      );
    }

    const shipmentId = positiveSafeShiprocketId(shiprocket.shipmentId);
    if (shipmentId === null) {
      throw new DomainError(
        'failed-precondition',
        'The saved Shiprocket shipment ID is invalid.',
      );
    }

    const awbAssignmentStatus = shiprocket.awbAssignmentStatus;
    if (
      shiprocket.awbCode ||
      shiprocket.awb_code ||
      awbAssignmentStatus === 'assigned' ||
      awbAssignmentStatus === 'in_progress' ||
      awbAssignmentStatus === 'outcome_unknown' ||
      (shiprocket.awbAssignmentAttemptId &&
        awbAssignmentStatus !== 'failed_retryable')
    ) {
      throw new DomainError(
        'failed-precondition',
        'A Shiprocket AWB already exists or is awaiting reconciliation.',
      );
    }
    if (
      awbAssignmentStatus === 'failed_retryable' &&
      input.retryFailedAwbAssignment !== true
    ) {
      throw new DomainError(
        'failed-precondition',
        'Confirm a deliberate retry after reviewing the rejected AWB assignment.',
      );
    }
    if (
      awbAssignmentStatus !== undefined &&
      awbAssignmentStatus !== null &&
      awbAssignmentStatus !== 'failed_retryable'
    ) {
      throw new DomainError(
        'failed-precondition',
        'The Shiprocket AWB assignment state is not safe to retry.',
      );
    }
    if (
      input.retryFailedAwbAssignment === true &&
      awbAssignmentStatus !== 'failed_retryable'
    ) {
      throw new DomainError(
        'failed-precondition',
        'Only a confirmed Shiprocket AWB rejection can be retried.',
      );
    }

    transaction.update(orderRef, {
      tracking: {
        ...tracking,
        shiprocket: {
          ...shiprocket,
          awbAssignmentStatus: 'in_progress',
          awbAssignmentAttemptId: attemptId,
          awbAssignmentStartedAt: startedAt,
          awbAssignmentFailureCode: null,
        },
      },
    });
    transaction.create(db.collection('adminAudit').doc(), {
      action: 'shiprocket.awb_assignment_started',
      uid,
      orderId,
      attemptId,
      shipmentId: String(shipmentId),
      createdAt: FieldValue.serverTimestamp(),
    });

    return {
      shipmentId,
      shiprocketOrderId: shiprocket.shiprocketOrderId,
    };
  });

  let awbDetails;
  try {
    const response = await assignRemoteAwb(assignment.shipmentId);
    const data = response?.response?.data;
    const awbCode =
      typeof data?.awb_code === 'string' ? data.awb_code.trim() : '';
    if (response?.awb_assign_status !== 1 || !awbCode) {
      const error = new Error(
        'Shiprocket AWB assignment outcome could not be confirmed.',
      );
      error.bookingOutcome = 'unknown';
      throw error;
    }

    const responseShipmentId =
      data.shipment_id === undefined || data.shipment_id === null
        ? assignment.shipmentId
        : positiveSafeShiprocketId(data.shipment_id);
    if (
      responseShipmentId === null ||
      responseShipmentId !== assignment.shipmentId
    ) {
      const error = new Error(
        'Shiprocket returned an unexpected shipment ID for AWB assignment.',
      );
      error.bookingOutcome = 'unknown';
      throw error;
    }

    let shiprocketOrderId;
    if (data.order_id !== undefined && data.order_id !== null) {
      const parsedOrderId = positiveSafeShiprocketId(data.order_id);
      const savedOrderId = positiveSafeShiprocketId(
        assignment.shiprocketOrderId,
      );
      if (
        parsedOrderId === null ||
        (savedOrderId !== null && parsedOrderId !== savedOrderId)
      ) {
        const error = new Error(
          'Shiprocket returned an unexpected order ID for AWB assignment.',
        );
        error.bookingOutcome = 'unknown';
        throw error;
      }
      shiprocketOrderId = String(parsedOrderId);
    }

    let courierCompanyId;
    if (data.courier_company_id !== undefined && data.courier_company_id !== null) {
      const parsedCourierCompanyId = positiveSafeShiprocketId(
        data.courier_company_id,
      );
      if (parsedCourierCompanyId === null) {
        const error = new Error(
          'Shiprocket returned an invalid courier company ID.',
        );
        error.bookingOutcome = 'unknown';
        throw error;
      }
      courierCompanyId = parsedCourierCompanyId;
    }

    let courierName;
    if (data.courier_name !== undefined && data.courier_name !== null) {
      if (typeof data.courier_name !== 'string' || !data.courier_name.trim()) {
        const error = new Error('Shiprocket returned an invalid courier name.');
        error.bookingOutcome = 'unknown';
        throw error;
      }
      courierName = data.courier_name.trim();
    }

    awbDetails = {
      shipmentId: String(responseShipmentId),
      ...(shiprocketOrderId ? { shiprocketOrderId } : {}),
      awbCode,
      ...(courierName ? { courierName } : {}),
      ...(courierCompanyId !== undefined ? { courierCompanyId } : {}),
    };
  } catch (error) {
    const definitelyNotAssigned = error?.bookingOutcome === 'not_created';
    const awbAssignmentStatus = definitelyNotAssigned
      ? 'failed_retryable'
      : 'outcome_unknown';
    await updateShiprocketAwbAssignmentState(
      db,
      orderRef,
      attemptId,
      uid,
      {
        awbAssignmentStatus,
        awbAssignmentFailureCode: definitelyNotAssigned
          ? 'shiprocket_rejected'
          : 'assignment_unconfirmed',
        awbAssignmentFailedAt: new Date().toISOString(),
      },
      'shiprocket.awb_assignment_failed',
    );

    throw new DomainError(
      'failed-precondition',
      definitelyNotAssigned
        ? 'Shiprocket rejected AWB assignment. Review it before explicitly retrying.'
        : 'Shiprocket AWB assignment outcome is unknown. Reconcile Shiprocket before retrying.',
    );
  }

  await updateShiprocketAwbAssignmentState(
    db,
    orderRef,
    attemptId,
    uid,
    {
      ...awbDetails,
      awbAssignmentStatus: 'assigned',
      awbAssignmentCompletedAt: new Date().toISOString(),
      awbAssignmentFailureCode: null,
    },
    'shiprocket.awb_assignment_completed',
  );

  return {
    orderId,
    ...awbDetails,
    awbAssignmentStatus: 'assigned',
  };
}

export async function generateShiprocketLabelForAdmin(
  db,
  request,
  { generateRemoteLabel = submitShiprocketLabel } = {},
) {
  const uid = requireAdministrator(request);
  const input = record(request.data ?? {}, 'Shiprocket label request');
  const orderId = text(input.orderId, 64, 'order ID');
  if (!/^[a-f0-9]{64}$/.test(orderId)) {
    throw new DomainError('invalid-argument', 'Invalid order.');
  }
  if (
    ['shipmentId', 'shipment_id', 'awbCode', 'awb_code', 'labelUrl', 'label_url']
      .some(field => Object.prototype.hasOwnProperty.call(input, field))
  ) {
    throw new DomainError(
      'invalid-argument',
      'Shipment and AWB details must come from the saved Shiprocket booking.',
    );
  }

  const orderRef = db.collection('orders').doc(orderId);
  const attemptId = randomUUID();
  const startedAt = new Date().toISOString();
  const labelRequest = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Order not found.');
    }

    const tracking = objectValue(snapshot.get('tracking'));
    const shiprocket = objectValue(tracking.shiprocket);
    if (shiprocket.awbAssignmentStatus !== 'assigned') {
      throw new DomainError(
        'failed-precondition',
        'A confirmed Shiprocket AWB is required before generating a label.',
      );
    }

    const shipmentId = positiveSafeShiprocketId(shiprocket.shipmentId);
    const awbCode =
      typeof shiprocket.awbCode === 'string'
        ? shiprocket.awbCode.trim()
        : '';
    if (shipmentId === null || !awbCode || awbCode.length > 64) {
      throw new DomainError(
        'failed-precondition',
        'The saved Shiprocket shipment ID or AWB is invalid.',
      );
    }

    const labelStatus = shiprocket.labelGenerationStatus;
    if (
      shiprocket.labelUrl ||
      labelStatus === 'generated' ||
      labelStatus === 'in_progress' ||
      labelStatus === 'outcome_unknown' ||
      shiprocket.labelGenerationAttemptId
    ) {
      throw new DomainError(
        'failed-precondition',
        'A Shiprocket label already exists or is awaiting reconciliation.',
      );
    }
    if (labelStatus !== undefined && labelStatus !== null) {
      throw new DomainError(
        'failed-precondition',
        'The Shiprocket label state is not safe to retry.',
      );
    }

    transaction.update(orderRef, {
      tracking: {
        ...tracking,
        shiprocket: {
          ...shiprocket,
          labelGenerationStatus: 'in_progress',
          labelGenerationAttemptId: attemptId,
          labelGenerationStartedAt: startedAt,
          labelGenerationFailureCode: null,
        },
      },
    });
    transaction.create(db.collection('adminAudit').doc(), {
      action: 'shiprocket.label_generation_started',
      uid,
      orderId,
      attemptId,
      shipmentId: String(shipmentId),
      createdAt: FieldValue.serverTimestamp(),
    });

    return { shipmentId, awbCode };
  });

  let labelUrl;
  try {
    const response = await generateRemoteLabel(labelRequest.shipmentId);
    if (
      response?.label_created !== 1 ||
      !validShiprocketLabelUrl(response?.label_url)
    ) {
      const error = new Error(
        'Shiprocket label generation outcome could not be confirmed.',
      );
      error.bookingOutcome = 'unknown';
      throw error;
    }
    labelUrl = response.label_url;
  } catch (error) {
    await updateShiprocketLabelGenerationState(
      db,
      orderRef,
      attemptId,
      uid,
      {
        labelGenerationStatus: 'outcome_unknown',
        labelGenerationFailureCode:
          error?.bookingOutcome === 'unknown'
            ? 'generation_unconfirmed'
            : 'generation_error',
        labelGenerationFailedAt: new Date().toISOString(),
      },
      'shiprocket.label_generation_failed',
    );

    throw new DomainError(
      'failed-precondition',
      'Shiprocket label generation outcome is unknown. Reconcile Shiprocket before retrying.',
    );
  }

  await updateShiprocketLabelGenerationState(
    db,
    orderRef,
    attemptId,
    uid,
    {
      shipmentId: String(labelRequest.shipmentId),
      awbCode: labelRequest.awbCode,
      labelUrl,
      labelGenerationStatus: 'generated',
      labelGenerationCompletedAt: new Date().toISOString(),
      labelGenerationFailureCode: null,
    },
    'shiprocket.label_generation_completed',
  );

  return {
    orderId,
    shipmentId: String(labelRequest.shipmentId),
    awbCode: labelRequest.awbCode,
    labelUrl,
    labelGenerationStatus: 'generated',
  };
}

function couponValues(input) {
  const code = text(input.code, 32, 'coupon code').toUpperCase();

  if (!couponCodePattern.test(code)) {
    throw new DomainError(
      'invalid-argument',
      'Check the coupon code.'
    );
  }

  if (!['fixed', 'percent'].includes(input.discountType)) {
    throw new DomainError(
      'invalid-argument',
      'Check the discount type.'
    );
  }

  const maxDiscount =
    input.discountType === 'percent' ? 100 : 1000000000;

  const discountValue = integer(
    input.discountValue,
    1,
    maxDiscount,
    'discount value'
  );

  const minimumOrderPaise = integer(
    input.minimumOrderPaise ?? 0,
    0,
    1000000000,
    'minimum order'
  );

  const usageLimit =
    input.usageLimit === null || input.usageLimit === undefined
      ? null
      : integer(input.usageLimit, 1, 1000000, 'usage limit');

  const expiresAtMs =
    input.expiresAtMs === null || input.expiresAtMs === undefined
      ? null
      : integer(
          input.expiresAtMs,
          Date.now() + 1,
          8640000000000000,
          'expiry date'
        );

  if (
    input.active !== undefined &&
    typeof input.active !== 'boolean'
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the coupon status.'
    );
  }

  return {
    code,
    discountType: input.discountType,
    discountValue,
    minimumOrderPaise,
    usageLimit,
    expiresAt:
      expiresAtMs === null
        ? null
        : Timestamp.fromMillis(expiresAtMs),
    active: input.active ?? true,
  };
}

function couponData(snapshot) {
  const data = snapshot.data();

  return {
    id: snapshot.id,
    code: data.code ?? snapshot.id,
    discountType: data.discountType ?? 'fixed',
    discountValue: Number.isSafeInteger(data.discountValue)
      ? data.discountValue
      : 0,
    minimumOrderPaise: Number.isSafeInteger(data.minimumOrderPaise)
      ? data.minimumOrderPaise
      : 0,
    usageLimit: Number.isInteger(data.usageLimit)
      ? data.usageLimit
      : null,
    expiresAtMs: data.expiresAt?.toMillis() ?? null,
    active: data.active === true,
  };
}

export async function listAdminCoupons(db, request) {
  requireAdministrator(request);

  const snapshot = await db
    .collection('coupons')
    .orderBy('createdAt', 'desc')
    .limit(200)
    .get();

  return {
    data: snapshot.docs.map(couponData),
    limit: 200,
  };
}

export async function saveAdminCoupon(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'coupon');
  const coupon = couponValues(input);

  const ref = db.collection('coupons').doc(coupon.code);
  const current = await ref.get();
  const batch = db.batch();

  batch.set(
    ref,
    {
      ...coupon,
      ...(current.exists
        ? {}
        : { createdAt: FieldValue.serverTimestamp() }),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  batch.create(db.collection('adminAudit').doc(), {
    uid,
    action: current.exists ? 'coupon.updated' : 'coupon.created',
    couponCode: coupon.code,
    createdAt: FieldValue.serverTimestamp(),
  });

  await batch.commit();

  return { code: coupon.code };
}

export async function setAdminCouponStatus(db, request) {
  const uid = requireAdministrator(request);
  const input = record(request.data, 'coupon status');
  const code = text(input.code, 32, 'coupon code').toUpperCase();

  if (
    !couponCodePattern.test(code) ||
    typeof input.active !== 'boolean'
  ) {
    throw new DomainError(
      'invalid-argument',
      'Check the coupon code and status.'
    );
  }

  const ref = db.collection('coupons').doc(code);

  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);

    if (!snapshot.exists) {
      throw new DomainError('not-found', 'Coupon not found.');
    }

    transaction.update(ref, {
      active: input.active,
      updatedAt: FieldValue.serverTimestamp(),
    });

    transaction.create(db.collection('adminAudit').doc(), {
      uid,
      action: input.active ? 'coupon.activated' : 'coupon.deactivated',
      couponCode: code,
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  return {
    code,
    active: input.active,
  };
}
