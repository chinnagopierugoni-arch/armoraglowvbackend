import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { DomainError } from './shared/domainError.js';
import { requireAdministrator, requireCustomer } from './access.js';

const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const uuidPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const COD_CONVENIENCE_FEE_PAISE = 600;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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

      return { orderId, orderNumber: previous.get('orderNumber') };
    }

    const profileRef = db.collection('profiles').doc(uid);

    const [profile, savedAddress, ...products] = await transaction.getAll(
      profileRef,
      profileRef.collection('addresses').doc(addressId),
      ...lines.map(line => db.collection('products').doc(line.productId)),
    );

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
      email: string(request.auth.token.email, 254, 'account email'),
      phone: shippingAddress.phone,
    };

    const priced = products.map((snapshot, index) => {
      const item = snapshot.data();
      const line = lines[index];

      if (
        item?.active !== true ||
        !Number.isInteger(item.stock) ||
        item.stock < line.quantity ||
        !Number.isSafeInteger(item.pricePaise) ||
        item.pricePaise < 0 ||
        item.pricePaise > 1000000000 ||
        typeof item.name !== 'string'
      ) {
        throw new DomainError(
          'failed-precondition',
          'An item is unavailable or has insufficient stock.'
        );
      }

      return {
        ...line,
        name: item.name,
        unitPricePaise: item.pricePaise,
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

    for (const [index, snapshot] of products.entries()) {
      transaction.update(snapshot.ref, {
        stock: snapshot.get('stock') - lines[index].quantity,
      });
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

    return { orderId, orderNumber };
  });
}

const transitions = new Map([
  ['pending', ['accepted', 'rejected', 'cancelled']],
  ['accepted', ['processing', 'cancelled']],
  ['processing', ['packed', 'cancelled']],
  ['packed', ['shipped', 'cancelled']],
  ['shipped', ['out_for_delivery']],
  ['out_for_delivery', ['delivered']],
]);

export async function updateOrderStatus(db, request, fixedStatus) {
  const uid = requireAdministrator(request);
  const { orderId, status: requested, reason = '', tracking } = request.data ?? {};
  const status = fixedStatus ?? requested;
  if (typeof orderId !== 'string' || !/^[a-f0-9]{64}$/.test(orderId)) {
    throw new DomainError('invalid-argument', 'Invalid order.');
  }
  const release = status === 'rejected' || status === 'cancelled';
  const note = string(reason, 240, 'order remarks', release);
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
    if (release) for (const item of order.get('items')) {
      transaction.update(db.collection('products').doc(item.productId), { stock: FieldValue.increment(item.quantity) });
    }
    transaction.update(ref, {
      status,
      history: FieldValue.arrayUnion({ previous, status, at: new Date().toISOString(), note }),
      ...(shipment ? { tracking: { ...existingTracking, ...shipment } } : {}),
      ...(status === 'accepted' ? { acceptedBy: uid, acceptedAt: FieldValue.serverTimestamp() } : {}),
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
