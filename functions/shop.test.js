import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrder, updateOrderStatus } from './shop.js';

test('creates a COD order without requiring Cashfree credentials', async () => {
  let createdOrder;
  const product = { active: true, stock: 2, pricePaise: 14900, name: 'Face Wash' };
  const refs = {
    profile: {
      collection: () => ({ doc: () => ({}) }),
    },
    product: {},
  };
  const db = {
    collection: name => ({
      doc: id => name === 'profiles' ? { ...refs.profile, id } : { id },
    }),
    runTransaction: async callback => callback({
      get: async () => ({ exists: false }),
      getAll: async () => [
        { exists: true, get: key => key === 'name' ? 'Customer' : undefined },
        {
          exists: true,
          data: () => ({
            name: 'Customer', phone: '9876543210', house: '1', line: 'Street', area: '',
            landmark: '', city: 'Hyderabad', district: 'Hyderabad', state: 'Telangana',
            postal: '500001', country: 'India',
          }),
        },
        {
          exists: true,
          ref: refs.product,
          data: () => product,
          get: key => product[key],
        },
      ],
      update: () => {},
      create: (_ref, value) => { createdOrder = value; },
    }),
  };

  const result = await createOrder(db, {
    auth: { uid: 'customer-test', token: { email: 'customer@example.test' } },
    data: {
      requestId: '01234567-89ab-cdef-0123-456789abcdef',
      addressId: 'address1',
      paymentMethod: 'cod',
      items: [{ productId: 'product1', quantity: 1 }],
    },
  });

  assert.match(result.orderNumber, /^AG-[A-F0-9]{16}$/);
  assert.equal(createdOrder.paymentMethod, 'cod');
  assert.equal(createdOrder.paymentStatus, 'pending');
  assert.equal(createdOrder.subtotalPaise, 14900);
  assert.equal(createdOrder.convenienceFeePaise, 600);
  assert.equal(createdOrder.totalPaise, 15500);
});

test('uses the saved profile mobile for Cashfree when the delivery address phone is unusable', async () => {
  let createdOrder;
  const product = { active: true, stock: 2, pricePaise: 14900, name: 'Face Wash' };
  const refs = {
    profile: {
      collection: () => ({ doc: () => ({}) }),
    },
    product: {},
  };
  const db = {
    collection: name => ({
      doc: id => name === 'profiles' ? { ...refs.profile, id } : { id },
    }),
    runTransaction: async callback => callback({
      get: async () => ({ exists: false }),
      getAll: async () => [
        {
          exists: true,
          get: key => ({ name: 'Customer', phone: '+91 (98765) 43210' })[key],
        },
        {
          exists: true,
          data: () => ({
            name: 'Customer', phone: '12345', house: '1', line: 'Street', area: '',
            landmark: '', city: 'Hyderabad', district: 'Hyderabad', state: 'Telangana',
            postal: '500001', country: 'India',
          }),
        },
        {
          exists: true,
          ref: refs.product,
          data: () => product,
          get: key => product[key],
        },
      ],
      update: () => {},
      create: (_ref, value) => { createdOrder = value; },
    }),
  };

  await createOrder(db, {
    auth: { uid: 'customer-test', token: { email: 'customer@example.test' } },
    data: {
      requestId: '01234567-89ab-cdef-0123-456789abcdef',
      addressId: 'address1',
      paymentMethod: 'cashfree',
      items: [{ productId: 'product1', quantity: 1 }],
    },
  });

  assert.equal(createdOrder.shippingAddress.phone, '9876543210');
  assert.equal(createdOrder.customerSnapshot.phone, '9876543210');
  assert.equal(createdOrder.subtotalPaise, 14900);
  assert.equal(createdOrder.convenienceFeePaise, 0);
  assert.equal(createdOrder.totalPaise, 14900);
});

test('prevents administrators from accepting an unpaid Cashfree order', async () => {
  const env = {
    NODE_ENV: process.env.NODE_ENV,
    FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
    AUTHORIZED_ADMIN_UID: process.env.AUTHORIZED_ADMIN_UID,
    AUTHORIZED_ADMIN_EMAIL: process.env.AUTHORIZED_ADMIN_EMAIL,
  };
  Object.assign(process.env, {
    NODE_ENV: 'test',
    FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099',
    AUTHORIZED_ADMIN_UID: 'admin-test',
    AUTHORIZED_ADMIN_EMAIL: 'admin@example.test',
  });
  const orderData = {
    status: 'pending',
    paymentMethod: 'cashfree',
    paymentStatus: 'pending',
  };
  const db = {
    collection: () => ({ doc: () => ({}) }),
    runTransaction: callback => callback({
      get: async () => ({
        exists: true,
        get: key => orderData[key],
      }),
      update: () => { throw new Error('An unpaid order must not be changed.'); },
      create: () => { throw new Error('An unpaid order must not be audited as accepted.'); },
    }),
  };

  try {
    await assert.rejects(
      updateOrderStatus(db, {
        auth: {
          uid: 'admin-test',
          token: { admin: true, email_verified: true, email: 'admin@example.test' },
        },
        data: { orderId: 'a'.repeat(64), status: 'accepted' },
      }),
      error => error.code === 'failed-precondition' && /payment must be verified/.test(error.message),
    );
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('preserves existing Shiprocket tracking when marking an order shipped', async () => {
  const env = {
    NODE_ENV: process.env.NODE_ENV,
    FIREBASE_AUTH_EMULATOR_HOST: process.env.FIREBASE_AUTH_EMULATOR_HOST,
    AUTHORIZED_ADMIN_UID: process.env.AUTHORIZED_ADMIN_UID,
    AUTHORIZED_ADMIN_EMAIL: process.env.AUTHORIZED_ADMIN_EMAIL,
  };
  Object.assign(process.env, {
    NODE_ENV: 'test',
    FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099',
    AUTHORIZED_ADMIN_UID: 'admin-test',
    AUTHORIZED_ADMIN_EMAIL: 'admin@example.test',
  });

  const shiprocketTracking = {
    shipmentId: 12345,
    awbCode: '123456789012',
    currentStatus: 'AWB Assigned',
  };
  const orderData = {
    status: 'packed',
    tracking: {
      courier: 'Existing Courier',
      shiprocket: shiprocketTracking,
      note: 'Existing tracking metadata',
    },
  };
  const orderRef = {};
  const db = {
    collection: name => ({
      doc: () => name === 'orders' ? orderRef : {},
    }),
    runTransaction: callback => callback({
      get: async () => ({
        exists: true,
        get: key => orderData[key],
      }),
      update: (_ref, updates) => Object.assign(orderData, updates),
      create: () => {},
    }),
  };

  try {
    await updateOrderStatus(db, {
      auth: {
        uid: 'admin-test',
        token: { admin: true, email_verified: true, email: 'admin@example.test' },
      },
      data: {
        orderId: 'a'.repeat(64),
        status: 'shipped',
        tracking: { courier: 'New Courier', number: 'TRACK-123' },
      },
    });

    assert.deepEqual(orderData.tracking, {
      courier: 'New Courier',
      number: 'TRACK-123',
      shiprocket: shiprocketTracking,
      note: 'Existing tracking metadata',
    });
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
