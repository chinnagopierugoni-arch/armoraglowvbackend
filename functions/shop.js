import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { DomainError } from './shared/domainError.js';
import { requireAdministrator, requireCustomer } from './access.js';

const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const uuidPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const COD_CONVENIENCE_FEE_PAISE = 600;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function safeOptionalText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export async function ensureOrderProfileAndAddress(db, auth, data) {
  const uid = auth?.uid;
  const addressId = data?.addressId;
  if (!uid || !addressId) return;

  const profRef = db.collection('profiles').doc(uid);
  const addrRef = profRef.collection('addresses').doc(addressId);
  const [profSnap, addrSnap] = await Promise.all([profRef.get(), addrRef.get()]);

  if (profSnap.exists && profSnap.get('name') && addrSnap.exists) {
    return;
  }

  let synced = null;
  const email = safeOptionalText(auth.token?.email || data?.profile?.email, 254).toLowerCase();
  if (email) {
    const key = createHash('sha256').update(email).digest('hex');
    const syncSnap = await db.collection('accountSyncStates').doc(key).get().catch(() => null);
    synced = syncSnap?.exists ? syncSnap.data() : null;
  }

  if (!profSnap.exists || !profSnap.get('name')) {
    const incomingProfile = data?.profile && typeof data.profile === 'object' ? data.profile : {};
    const syncedProfile = synced?.profile && typeof synced.profile === 'object' ? synced.profile : {};
    const name =
      safeOptionalText(incomingProfile.name, 120) ||
      safeOptionalText(syncedProfile.name, 120) ||
      safeOptionalText(auth.token?.name, 120) ||
      'AromaGlowv Customer';
    const phone =
      safeOptionalText(incomingProfile.phone, 16) ||
      safeOptionalText(syncedProfile.phone, 16) ||
      safeOptionalText(data?.address?.phone, 16);
    await profRef.set(
      {
        name,
        phone,
        ...(email ? { email } : {}),
        phoneVerified: true,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  }

  if (!addrSnap.exists) {
    const candidateFromBody =
      data?.address && typeof data.address === 'object' && !Array.isArray(data.address)
        ? data.address
        : null;
    const candidateFromSync = Array.isArray(synced?.addresses)
      ? synced.addresses.find(item => item && item.id === addressId) ?? synced.addresses[0]
      : null;
    const src = candidateFromBody || candidateFromSync;
    if (src && typeof src === 'object') {
      const city = safeOptionalText(src.city, 120);
      const district = safeOptionalText(src.district, 120) || city;
      const addressDoc = {
        name:
          safeOptionalText(src.name, 120) ||
          safeOptionalText(data?.profile?.name, 120) ||
          'AromaGlowv Customer',
        phone: safeOptionalText(src.phone, 16).replace(/[ ()-]/g, ''),
        house: safeOptionalText(src.house, 80),
        line: safeOptionalText(src.line, 240),
        area: safeOptionalText(src.area, 120),
        landmark: safeOptionalText(src.landmark, 120),
        city,
        district,
        state: safeOptionalText(src.state, 120),
        postal: safeOptionalText(src.postal, 6),
        country: 'India',
        label: ['Home', 'Work', 'Other'].includes(src.label) ? src.label : 'Home',
      };
      if (addressDoc.house && addressDoc.line && addressDoc.city && addressDoc.state && addressDoc.postal) {
        const shipRef = profRef.collection('preferences').doc('shipping');
        await Promise.all([
          addrRef.set(addressDoc, { merge: true }),
          shipRef.get().then(s => (s.exists ? null : shipRef.set({ defaultAddressId: addressId }))),
        ]);
      }
    }
  }
}

function string(value, max, label, required = true) {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) {
    throw new DomainError('invalid-argument', `Check ${label}.`);
  }
  return value.trim();
}

function cashfreeIndianMobileNumber(value) {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  if (digits.length === 10) return digits;
  return digits.length === 12 && digits.startsWith('91')
    ? digits.slice(2)
    : '';
}

export async function createOrder(db, request) {
  const uid = requireCustomer(request);
  const { requestId, items, addressId, paymentMethod } = request.data ?? {};

  if (paymentMethod !== undefined && !['cashfree', 'cod'].includes(paymentMethod)) {
    throw new DomainError('invalid-argument', 'Choose a supported payment method.');
  }

  if (
    typeof requestId !== 'string' ||
    !uuidPattern.test(requestId) ||
    typeof addressId !== 'string' ||
    !idPattern.test(addressId) ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > 50
  ) {
    throw new DomainError('invalid-argument', 'Check the checkout request.');
  }

  const seen = new Set();

  const lines = items.map(item => {
    const { productId, quantity } = item ?? {};

    if (
      typeof productId !== 'string' ||
      !idPattern.test(productId) ||
      seen.has(productId) ||
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 99
    ) {
      throw new DomainError('invalid-argument', 'Check the products and quantities.');
    }

    seen.add(productId);
    return { productId, quantity };
  }).sort((a, b) => a.productId.localeCompare(b.productId, 'en'));

  const signature = paymentMethod
    ? hash({ lines, addressId, paymentMethod })
    : hash({ lines, addressId });

  const orderId = hash([uid, requestId.toLowerCase()]);
  const order = db.collection('orders').doc(orderId);
  const orderNumber = `AG-${orderId.slice(0, 16).toUpperCase()}`;

  return db.runTransaction(async transaction => {
    const previous = await transaction.get(order);

    if (previous.exists) {
      if (
        previous.get('customerId') !== uid ||
        previous.get('signature') !== signature
      ) {
        throw new DomainError(
          'already-exists',
          'This checkout request was already used for a different order.'
        );
      }

      return { orderId, orderNumber: previous.get('orderNumber'), outOfStockProducts: [] };
    }

    const profileRef = db.collection('profiles').doc(uid);
    const notifRefs = lines.map(line =>
      db.collection('adminNotifications').doc(`out_of_stock_${line.productId}`),
    );

    const allRefs = [
      profileRef,
      profileRef.collection('addresses').doc(addressId),
      ...lines.map(line => db.collection('products').doc(line.productId)),
      ...notifRefs,
    ];
    const snapshots = await transaction.getAll(...allRefs);
    const profile = snapshots[0];
    const savedAddress = snapshots[1];
    const products = snapshots.slice(2, 2 + lines.length);
    const notifSnapshots = snapshots.slice(2 + lines.length);

    if (!profile.exists || !savedAddress.exists) {
      throw new DomainError(
        'failed-precondition',
        'Complete your profile and choose one of your saved delivery addresses.'
      );
    }

    const address = savedAddress.data();
    const deliveryPhone = paymentMethod === 'cashfree'
      ? cashfreeIndianMobileNumber(address.phone) ||
        cashfreeIndianMobileNumber(profile.get('phone'))
      : string(address.phone, 16, 'delivery phone');

    if (paymentMethod === 'cashfree' && !deliveryPhone) {
      throw new DomainError(
        'invalid-argument',
        'Add a valid Indian mobile number to your profile or delivery address before paying.'
      );
    }

    const shippingAddress = {
      name: string(address.name, 120, 'recipient name'),
      phone: deliveryPhone,
      house: string(address.house, 80, 'house or flat number'),
      line: string(address.line, 240, 'street address'),
      area: string(address.area, 120, 'area', false),
      landmark: string(address.landmark, 120, 'landmark', false),
      city: string(address.city, 120, 'city'),
      district: string(address.district, 120, 'district'),
      state: string(address.state, 120, 'state'),
      postal: string(address.postal, 6, 'PIN code'),
      country: string(address.country, 80, 'country'),
    };

    if (
      shippingAddress.country !== 'India' ||
      !/^[1-9][0-9]{5}$/.test(shippingAddress.postal) ||
      !/^\+?\d{7,15}$/.test(shippingAddress.phone)
    ) {
      throw new DomainError(
        'invalid-argument',
        'Check your saved address phone, country, and PIN code.'
      );
    }

    const customerSnapshot = {
      name: string(profile.get('name'), 120, 'profile name'),
      email: string(request.auth.token?.email || profile.get('email'), 254, 'account email'),
      phone: shippingAddress.phone,
    };

    const priced = products.map((snapshot, index) => {
      const item = snapshot.data();
      const line = lines[index];

      if (item?.active !== true || typeof item.name !== 'string') {
        throw new DomainError(
          'failed-precondition',
          'An item is unavailable right now.'
        );
      }

      if (!Number.isInteger(item.stock) || item.stock <= 0) {
        throw new DomainError(
          'failed-precondition',
          `${item.name} is currently out of stock.`
        );
      }

      if (item.stock < line.quantity) {
        throw new DomainError(
          'failed-precondition',
          `${item.name} only has ${item.stock} left in stock.`
        );
      }

      if (
        !Number.isSafeInteger(item.pricePaise) ||
        item.pricePaise < 0 ||
        item.pricePaise > 1000000000
      ) {
        throw new DomainError(
          'failed-precondition',
          'An item has an invalid price.'
        );
      }

      return {
        ...line,
        name: item.name,
        unitPricePaise: item.pricePaise,
        imageUrl: typeof item.imageUrl === 'string' && item.imageUrl.trim() ? item.imageUrl.trim() : null,
        weightGrams:
          Number.isSafeInteger(item.weightGrams) && item.weightGrams > 0
            ? item.weightGrams
            : null,
      };
    });

    const subtotalPaise = priced.reduce(
      (total, item) => total + item.unitPricePaise * item.quantity,
      0
    );
    const convenienceFeePaise = paymentMethod === 'cod' ? COD_CONVENIENCE_FEE_PAISE : 0;
    const totalPaise = subtotalPaise + convenienceFeePaise;

    const outOfStockProducts = [];
    const deductOnCreate = paymentMethod !== 'cashfree';
    if (deductOnCreate) {
      for (const [index, snapshot] of products.entries()) {
        const line = lines[index];
        const remainingStock = snapshot.get('stock') - line.quantity;
        transaction.update(snapshot.ref, {
          stock: remainingStock,
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (remainingStock <= 0) {
          const productName = priced[index].name;
          const notifSnap = notifSnapshots[index];
          const notifRef = notifSnap?.ref ?? db.collection('adminNotifications').doc(`out_of_stock_${snapshot.id}`);
          const alertDoc = {
            type: 'out_of_stock',
            severity: 'critical',
            productId: snapshot.id,
            productName,
            stock: remainingStock,
            purchasedQuantity: line.quantity,
            orderId,
            orderNumber,
            customerName: customerSnapshot.name,
            message: `${productName} is now out of stock (0 left after order ${orderNumber}).`,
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
          outOfStockProducts.push({
            productId: snapshot.id,
            productName,
            stock: remainingStock,
            purchasedQuantity: line.quantity,
          });
        }
      }
    }

    transaction.create(order, {
      customerId: uid,
      orderNumber,
      signature,
      items: priced,
      shippingAddress,
      customerSnapshot,
      subtotalPaise,
      convenienceFeePaise,
      totalPaise,
      status: 'pending',
      paymentStatus: 'pending',
      stockDeducted: deductOnCreate,
      createdAt: FieldValue.serverTimestamp(),
      ...(paymentMethod ? { paymentMethod } : {}),
      history: [
        {
          previous: null,
          status: 'pending',
          at: new Date().toISOString(),
        },
      ],
    });

    return { orderId, orderNumber, outOfStockProducts };
  });
}

const transitions = new Map([
  ['pending', ['accepted', 'rejected', 'cancelled']],
  ['accepted', ['processing', 'cancelled']],
  ['processing', ['packed', 'cancelled']],
  ['packed', ['shipped', 'cancelled']],
  ['shipped', ['out_for_delivery']],
  ['out_for_delivery', ['delivered']],
  ['return_requested', ['returned', 'delivered']],
]);

const CUSTOMER_CANCELLABLE_STATUSES = new Set(['pending', 'accepted', 'processing', 'packed']);

export async function cancelCustomerOrder(db, request) {
  const uid = requireCustomer(request);
  const { orderId, reason = 'Cancelled by customer' } = request.data ?? {};
  if (typeof orderId !== 'string' || !/^[a-f0-9]{64}$/.test(orderId)) {
    throw new DomainError('invalid-argument', 'Invalid order ID.');
  }
  const note = string(reason || 'Cancelled by customer', 240, 'cancellation reason');
  const ref = db.collection('orders').doc(orderId);

  return db.runTransaction(async transaction => {
    const order = await transaction.get(ref);
    if (!order.exists || order.get('customerId') !== uid) {
      throw new DomainError('not-found', 'Order not found.');
    }
    const previous = order.get('status');
    if (previous === 'cancelled') {
      return { orderId, status: 'cancelled' };
    }
    if (!CUSTOMER_CANCELLABLE_STATUSES.has(previous)) {
      throw new DomainError(
        'failed-precondition',
        'Orders that have already shipped or been delivered cannot be cancelled. You can request a return after delivery.',
      );
    }

    const items = Array.isArray(order.get('items')) ? order.get('items') : [];
    const validItems = items.filter(
      item => item?.productId && Number.isInteger(item.quantity) && item.quantity > 0,
    );
    const shouldRestoreStock =
      order.get('stockDeducted') === true ||
      (order.get('stockDeducted') !== false &&
        (order.get('paymentMethod') !== 'cashfree' || order.get('paymentStatus') === 'paid'));
    const notifSnaps = shouldRestoreStock && validItems.length && typeof transaction.getAll === 'function'
      ? await transaction.getAll(
          ...validItems.map(item => db.collection('adminNotifications').doc(`out_of_stock_${item.productId}`)),
        )
      : [];

    if (shouldRestoreStock) {
      for (const [idx, item] of validItems.entries()) {
        transaction.update(db.collection('products').doc(item.productId), {
          stock: FieldValue.increment(item.quantity),
          updatedAt: FieldValue.serverTimestamp(),
        });
        const notifSnap = notifSnaps[idx];
        if (notifSnap?.exists && notifSnap.get('resolved') !== true) {
          transaction.update(notifSnap.ref, {
            resolved: true,
            stock: item.quantity,
            resolvedReason: 'Order cancelled by customer and stock restored.',
            resolvedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
    }

    transaction.update(ref, {
      status: 'cancelled',
      cancelledBy: uid,
      cancelledAt: FieldValue.serverTimestamp(),
      cancellationReason: note,
      ...(order.get('paymentStatus') === 'paid' ? { refundStatus: 'pending' } : {}),
      history: FieldValue.arrayUnion({
        previous,
        status: 'cancelled',
        at: new Date().toISOString(),
        note,
      }),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { orderId, status: 'cancelled' };
  });
}

export async function requestCustomerOrderReturn(db, request) {
  const uid = requireCustomer(request);
  const { orderId, reason } = request.data ?? {};
  if (typeof orderId !== 'string' || !/^[a-f0-9]{64}$/.test(orderId)) {
    throw new DomainError('invalid-argument', 'Invalid order ID.');
  }
  const note = string(reason, 240, 'return reason');
  const ref = db.collection('orders').doc(orderId);

  return db.runTransaction(async transaction => {
    const order = await transaction.get(ref);
    if (!order.exists || order.get('customerId') !== uid) {
      throw new DomainError('not-found', 'Order not found.');
    }
    const previous = order.get('status');
    if (previous === 'return_requested') {
      return { orderId, status: 'return_requested' };
    }
    if (previous !== 'delivered') {
      throw new DomainError(
        'failed-precondition',
        'Returns can only be requested once the order has been delivered.',
      );
    }

    const nowIso = new Date().toISOString();
    transaction.update(ref, {
      status: 'return_requested',
      returnRequest: {
        reason: note,
        requestedAt: nowIso,
        requestedBy: uid,
        status: 'pending',
      },
      history: FieldValue.arrayUnion({
        previous,
        status: 'return_requested',
        at: nowIso,
        note,
      }),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { orderId, status: 'return_requested' };
  });
}

export async function updateOrderStatus(db, request, fixedStatus) {
  const uid = requireAdministrator(request);
  const { orderId, status: requested, reason = '', tracking } = request.data ?? {};
  const status = fixedStatus ?? requested;
  if (typeof orderId !== 'string' || !/^[a-f0-9]{64}$/.test(orderId)) {
    throw new DomainError('invalid-argument', 'Invalid order.');
  }
  const release = status === 'rejected' || status === 'cancelled';
  const approveReturn = status === 'returned';
  const note = string(reason, 240, 'order remarks', release || approveReturn);
  const shipment = status === 'shipped' ? {
    courier: string(tracking?.courier, 120, 'courier'),
    number: string(tracking?.number, 120, 'tracking number'),
  } : null;
  const ref = db.collection('orders').doc(orderId);
  await db.runTransaction(async transaction => {
    const order = await transaction.get(ref);
    if (!order.exists) throw new DomainError('not-found', 'Order not found.');
    const previous = order.get('status');
    if (previous === status) return;
    if (!transitions.get(previous)?.includes(status)) throw new DomainError('failed-precondition', 'This order cannot move to the requested status.');
    const currentTracking = order.get('tracking');
    const existingTracking =
      currentTracking && typeof currentTracking === 'object' && !Array.isArray(currentTracking)
        ? currentTracking
        : {};
    if (status === 'accepted' && order.get('paymentMethod') === 'cashfree' &&
        order.get('paymentStatus') !== 'paid') {
      throw new DomainError('failed-precondition', 'Cashfree payment must be verified before accepting this order.');
    }
    if (release && order.get('paymentStatus') !== 'pending') {
      throw new DomainError('failed-precondition', 'Paid orders require the refund workflow.');
    }
    const orderItems = Array.isArray(order.get('items')) ? order.get('items') : [];
    const restoreNotifSnaps = (release || approveReturn) && orderItems.length && typeof transaction.getAll === 'function'
      ? await transaction.getAll(
          ...orderItems
            .filter(item => item?.productId && Number.isInteger(item.quantity) && item.quantity > 0)
            .map(item => db.collection('adminNotifications').doc(`out_of_stock_${item.productId}`)),
        )
      : [];
    if (release || approveReturn) {
      let notifIdx = 0;
      for (const item of orderItems) {
        if (!item?.productId || !Number.isInteger(item.quantity) || item.quantity <= 0) continue;
        transaction.update(db.collection('products').doc(item.productId), {
          stock: FieldValue.increment(item.quantity),
          updatedAt: FieldValue.serverTimestamp(),
        });
        const notifSnap = restoreNotifSnaps[notifIdx++];
        if (notifSnap?.exists && notifSnap.get('resolved') !== true) {
          transaction.update(notifSnap.ref, {
            resolved: true,
            stock: item.quantity,
            resolvedReason: `Stock restored after order ${status}.`,
            resolvedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
    }
    const existingReturn = order.get('returnRequest');
    const returnPatch = previous === 'return_requested'
      ? {
          returnRequest: {
            ...(existingReturn && typeof existingReturn === 'object' ? existingReturn : {}),
            status: approveReturn ? 'approved' : 'rejected',
            reviewedAt: new Date().toISOString(),
            reviewedBy: uid,
            adminNote: note,
          },
          ...(approveReturn && order.get('paymentStatus') === 'paid' ? { refundStatus: 'pending' } : {}),
        }
      : {};
    transaction.update(ref, {
      status,
      ...returnPatch,
      history: FieldValue.arrayUnion({ previous, status, at: new Date().toISOString(), note }),
      ...(shipment ? { tracking: { ...existingTracking, ...shipment } } : {}),
      ...(status === 'accepted' ? { acceptedBy: uid, acceptedAt: FieldValue.serverTimestamp() } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(db.collection('adminAudit').doc(), {
      action: 'order.status_changed', uid, orderId, previous, status, note,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
  return { orderId };
}

export async function addProduct(db, request) {
  const uid = requireAdministrator(request);
  const { name, description, pricePaise, stock } = request.data ?? {};
  if (!Number.isSafeInteger(pricePaise) || pricePaise < 0 || pricePaise > 1000000000 ||
      !Number.isInteger(stock) || stock < 0 || stock > 1000000) {
    throw new HttpsError('invalid-argument', 'Check stock and price.');
  }
  const ref = db.collection('products').doc();
  const batch = db.batch();
  batch.create(ref, {
    name: string(name, 120, 'product name'),
    description: string(description ?? '', 2000, 'description', false),
    pricePaise, stock, active: true,
  });
  batch.create(db.collection('adminAudit').doc(), {
    action: 'product.created', uid, productId: ref.id, createdAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
  return { productId: ref.id };
}

function reviewTimestampMs(value) {
  if (!value) return 0;
  if (typeof value?.toMillis === 'function') {
    try { return value.toMillis(); } catch { return 0; }
  }
  if (typeof value?.toDate === 'function') {
    try { return value.toDate().getTime(); } catch { return 0; }
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function reviewIsoString(value) {
  const ms = reviewTimestampMs(value);
  return ms > 0 ? new Date(ms).toISOString() : new Date().toISOString();
}

export async function findVerifiedPurchaseForProduct(db, uid, productId) {
  if (typeof uid !== 'string' || !uid.trim() || typeof productId !== 'string' || !idPattern.test(productId)) {
    return { purchased: false };
  }
  const snap = await db.collection('orders').where('customerId', '==', uid).limit(50).get();
  for (const doc of snap.docs) {
    const order = doc.data() ?? {};
    const status = String(order.status ?? '').toLowerCase();
    if (status === 'cancelled' || status === 'rejected' || status === 'returned') continue;
    if (order.paymentMethod === 'cashfree' && order.paymentStatus !== 'paid') continue;
    const items = Array.isArray(order.items) ? order.items : [];
    if (items.some(item => item?.productId === productId)) {
      return {
        purchased: true,
        orderId: doc.id,
        orderNumber: order.orderNumber ?? doc.id,
        customerName: order.customerSnapshot?.name ?? '',
      };
    }
  }
  return { purchased: false };
}

function serializeReviewDoc(doc, viewerUid = null) {
  const data = doc.data() ?? {};
  const rating = Number.isInteger(data.rating) ? Math.min(5, Math.max(1, data.rating)) : 5;
  return {
    id: doc.id,
    productId: data.productId ?? '',
    rating,
    comment: typeof data.comment === 'string' ? data.comment : '',
    authorName: typeof data.authorName === 'string' && data.authorName.trim()
      ? data.authorName.trim()
      : 'Verified Customer',
    verifiedPurchase: data.verifiedPurchase !== false,
    createdAt: reviewIsoString(data.createdAt ?? data.updatedAt),
    updatedAt: reviewIsoString(data.updatedAt ?? data.createdAt),
    isOwn: Boolean(viewerUid && data.customerId === viewerUid),
    _sortMs: reviewTimestampMs(data.updatedAt ?? data.createdAt),
  };
}

export async function listProductReviews(db, { productId, uid = null } = {}) {
  if (typeof productId !== 'string' || !idPattern.test(productId)) {
    throw new DomainError('invalid-argument', 'Check the product ID.');
  }
  const [reviewSnap, purchase] = await Promise.all([
    db.collection('productReviews').where('productId', '==', productId).limit(100).get().catch(() => ({ docs: [] })),
    uid ? findVerifiedPurchaseForProduct(db, uid, productId).catch(() => ({ purchased: false })) : Promise.resolve({ purchased: false }),
  ]);

  const mapped = reviewSnap.docs
    .filter(doc => (doc.data()?.productId ?? productId) === productId)
    .map(doc => serializeReviewDoc(doc, uid))
    .sort((a, b) => b._sortMs - a._sortMs)
    .map(({ _sortMs: _ignored, ...rest }) => rest);

  const reviewCount = mapped.length;
  const averageRating = reviewCount
    ? Number((mapped.reduce((sum, item) => sum + item.rating, 0) / reviewCount).toFixed(1))
    : 0;
  const myReview = uid ? (mapped.find(item => item.isOwn) ?? null) : null;

  return {
    productId,
    reviews: mapped,
    reviewCount,
    averageRating,
    canReview: Boolean(uid && purchase.purchased),
    myReview,
    reason: uid
      ? (purchase.purchased
          ? null
          : 'You can review and comment on this product only after purchasing it.')
      : 'Sign in after buying this product to add your rating and comment.',
  };
}

export async function submitProductReview(db, request) {
  const uid = requireCustomer(request);
  const { productId, rating, comment } = request.data ?? {};
  if (typeof productId !== 'string' || !idPattern.test(productId)) {
    throw new DomainError('invalid-argument', 'Check the product ID.');
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new DomainError('invalid-argument', 'Choose a star rating from 1 to 5.');
  }
  const cleanComment = string(comment, 1000, 'review comment');
  if (cleanComment.length < 2) {
    throw new DomainError('invalid-argument', 'Please write a short comment for your review.');
  }

  const productRef = db.collection('products').doc(productId);
  const productSnap = await productRef.get();
  if (!productSnap.exists) {
    throw new DomainError('not-found', 'Product not found.');
  }

  const purchase = await findVerifiedPurchaseForProduct(db, uid, productId);
  if (!purchase.purchased) {
    throw new DomainError(
      'permission-denied',
      'You can review and comment on this product only after buying it.',
    );
  }

  const profSnap = await db.collection('profiles').doc(uid).get().catch(() => null);
  const authorName =
    safeOptionalText(profSnap?.exists ? profSnap.get('name') : '', 80) ||
    safeOptionalText(purchase.customerName, 80) ||
    safeOptionalText(request.auth?.token?.name, 80) ||
    'Verified Customer';

  const reviewId = `${productId}_${uid}`;
  const reviewRef = db.collection('productReviews').doc(reviewId);
  const existing = await reviewRef.get().catch(() => null);
  const nowIso = new Date().toISOString();
  const payload = {
    productId,
    customerId: uid,
    authorName,
    rating,
    comment: cleanComment,
    verifiedPurchase: true,
    orderId: purchase.orderId,
    orderNumber: purchase.orderNumber,
    ...(existing?.exists ? {} : { createdAt: FieldValue.serverTimestamp(), createdAtIso: nowIso }),
    updatedAt: FieldValue.serverTimestamp(),
    updatedAtIso: nowIso,
  };
  await reviewRef.set(payload, { merge: true });

  const summary = await listProductReviews(db, { productId, uid });
  await productRef.update({
    ratingAverage: summary.averageRating,
    reviewCount: summary.reviewCount,
    updatedAt: FieldValue.serverTimestamp(),
  }).catch(() => {});

  return {
    review: summary.myReview,
    ...summary,
  };
}
