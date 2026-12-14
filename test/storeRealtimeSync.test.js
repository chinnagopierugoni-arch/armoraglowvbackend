import assert from 'node:assert/strict';
import express from 'express';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { receiveImage } from '../utils/imageUploadMiddleware.js';
import {
  cancelCustomerOrder,
  createOrder,
  ensureOrderProfileAndAddress,
  listProductReviews,
  submitProductReview,
} from '../functions/shop.js';
import { verifyAndMarkCashfreeOrderPaid } from '../services/cashfree.js';
import {
  StoreRealtimeHub,
  fetchPublicCatalogSnapshot,
  issueAdminStreamTicket,
  verifyAdminStreamTicket,
} from '../services/storeRealtimeSync.js';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../config/firebase.js') {
      return {
        url: 'data:text/javascript,export const db = {};',
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});
const {
  acknowledgeAdminNotification,
  getAdminDashboard,
  listAdminNotifications,
  listAdminOrders,
  listAdminProducts,
  saveAdminProduct,
  setAdminInventory,
} = await import('../functions/admin.js');
hooks.deregister();

test('issues and verifies short-lived HMAC admin stream tickets and rejects tampered ones', () => {
  const { ticket, expiresInMs } = issueAdminStreamTicket('admin-uid-123');
  assert.ok(expiresInMs >= 60_000);
  const verified = verifyAdminStreamTicket(ticket);
  assert.equal(verified.uid, 'admin-uid-123');

  assert.throws(() => verifyAdminStreamTicket(`${ticket}tamper`));
  assert.throws(() => verifyAdminStreamTicket('invalid'));
});

test('fetchPublicCatalogSnapshot serializes Firestore Timestamps and includes categories', async () => {
  const fakeTimestamp = {
    toDate() {
      return new Date('2026-12-09T10:00:00.000Z');
    },
  };
  const fakeDb = {
    collection(name) {
      if (name === 'products') {
        return {
          where() {
            return {
              limit() {
                return {
                  async get() {
                    return {
                      docs: [
                        {
                          id: 'prod-1',
                          data: () => ({
                            name: 'Glow Serum',
                            pricePaise: 99900,
                            stock: 15,
                            active: true,
                            updatedAt: fakeTimestamp,
                          }),
                        },
                      ],
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        orderBy() {
          return {
            limit() {
              return {
                async get() {
                  return {
                    docs: [
                      {
                        id: 'serum',
                        data: () => ({ name: 'Serums', slug: 'serum' }),
                      },
                    ],
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const snapshot = await fetchPublicCatalogSnapshot(fakeDb);
  assert.equal(snapshot.products.length, 1);
  assert.equal(snapshot.products[0].id, 'prod-1');
  assert.equal(snapshot.products[0].updatedAt, '2026-12-09T10:00:00.000Z');
  assert.equal(snapshot.categories.length, 1);
  assert.equal(snapshot.categories[0].name, 'Serums');
});

test('StoreRealtimeHub broadcasts admin order and catalog notifications in real time', async () => {
  const hub = new StoreRealtimeHub();
  const events = [];
  const unsub = hub.subscribeAdmin(evt => events.push(evt));

  try {
    hub.notifyCatalogChanged(null);
    hub.notifyOrdersChanged({ orderNumber: 'AG-1234' });
    await new Promise(resolve => setTimeout(resolve, 140));

    assert.ok(events.some(e => e.topic === 'catalog'));
    assert.ok(events.some(e => e.topic === 'orders' && e.orderNumber === 'AG-1234'));
  } finally {
    unsub();
    hub.stop();
  }
});

test('ensureOrderProfileAndAddress hydrates missing profile/address so placed orders appear in Admin Panel', async () => {
  const store = {
    profiles: new Map(),
    addresses: new Map(),
    preferences: new Map(),
    products: new Map([
      ['prod-sunscreen', { name: 'Glowv Sunscreen', pricePaise: 49900, stock: 10, active: true, weightGrams: 50 }],
    ]),
    orders: new Map(),
  };
  const makeSnapshot = (id, data) => ({
    id,
    exists: Boolean(data),
    data: () => data,
    get: key => (data ? data[key] : undefined),
    ref: { _collection: null, _id: id },
  });
  const docRef = (colName, docId, subPath) => ({
    _col: colName,
    _id: docId,
    _sub: subPath,
    async get() {
      if (subPath === 'addresses') return makeSnapshot(docId, store.addresses.get(docId));
      if (subPath === 'preferences') return makeSnapshot(docId, store.preferences.get(docId));
      return makeSnapshot(docId, store[colName]?.get(docId));
    },
    async set(val, opts) {
      const target =
        subPath === 'addresses'
          ? store.addresses
          : subPath === 'preferences'
            ? store.preferences
            : store[colName];
      const existing = target.get(docId) ?? {};
      target.set(docId, opts?.merge ? { ...existing, ...val } : val);
    },
    collection(sub) {
      return {
        doc: subId => docRef(colName, `${docId}/${subId}`, sub),
      };
    },
  });
  const db = {
    collection(name) {
      return {
        doc: id => docRef(name, id),
        where() {
          return this;
        },
        orderBy() {
          return this;
        },
        limit() {
          return this;
        },
        count() {
          return {
            async get() {
              const size = name === 'products' ? store.products.size : store[name]?.size ?? 0;
              return { data: () => ({ count: size }) };
            },
          };
        },
        aggregate() {
          return {
            async get() {
              return { data: () => ({ totalPaise: 0 }) };
            },
          };
        },
        async get() {
          const map = store[name] ?? new Map();
          return {
            docs: [...map.entries()].map(([id, val]) => makeSnapshot(id, val)),
          };
        },
      };
    },
    async runTransaction(cb) {
      return cb({
        async get(ref) {
          return ref.get();
        },
        async getAll(...refs) {
          return Promise.all(
            refs.map(async r => {
              const snap = await r.get();
              snap.ref = r;
              return snap;
            }),
          );
        },
        update(ref, patch) {
          const target = store[ref._col];
          const existing = target.get(ref._id) ?? {};
          target.set(ref._id, { ...existing, ...patch });
        },
        create(ref, value) {
          const createdValue = {
            ...value,
            createdAt: { toMillis: () => 1_765_000_000_000 },
          };
          store[ref._col].set(ref._id, createdValue);
        },
      });
    },
  };

  const auth = { uid: 'second-device-uid', token: { email: 'user2@example.com' } };
  const payload = {
    requestId: '01234567-89ab-cdef-0123-456789abcdef',
    addressId: 'addr-2',
    paymentMethod: 'cod',
    items: [{ productId: 'prod-sunscreen', quantity: 1 }],
    profile: { name: 'Second Device User', phone: '9876543210', email: 'user2@example.com' },
    address: {
      name: 'Second Device User',
      phone: '9876543210',
      house: '42',
      line: 'MG Road',
      city: 'Hyderabad',
      state: 'Telangana',
      postal: '500001',
    },
  };

  await ensureOrderProfileAndAddress(db, auth, payload);
  const created = await createOrder(db, { auth, data: payload });
  assert.match(created.orderNumber, /^AG-[A-F0-9]{16}$/);

  const prevUid = process.env.AUTHORIZED_ADMIN_UID;
  const prevEmail = process.env.AUTHORIZED_ADMIN_EMAIL;
  const prevExpUid = process.env.EXPECTED_SUPER_ADMIN_UID;
  const prevExpEmail = process.env.EXPECTED_SUPER_ADMIN_EMAIL;
  process.env.AUTHORIZED_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.AUTHORIZED_ADMIN_EMAIL = 'admin@aromaglowv.in';
  process.env.EXPECTED_SUPER_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.EXPECTED_SUPER_ADMIN_EMAIL = 'admin@aromaglowv.in';
  try {
    const adminReq = {
      auth: {
        uid: process.env.AUTHORIZED_ADMIN_UID,
        token: {
          email: process.env.AUTHORIZED_ADMIN_EMAIL,
          email_verified: true,
          admin: true,
        },
      },
      data: {},
    };
    const adminOrders = await listAdminOrders(db, adminReq);
    const dash = await getAdminDashboard(db, adminReq);

    assert.equal(adminOrders.length, 1);
    assert.equal(adminOrders[0].orderNumber, created.orderNumber);
    assert.equal(adminOrders[0].customerSnapshot.name, 'Second Device User');
    assert.equal(adminOrders[0].totalPaise, 50500); // 49900 + 600 COD fee
    assert.equal(dash.totalOrders, 1);
    assert.equal(dash.recentOrders[0].orderNumber, created.orderNumber);
  } finally {
    if (prevUid === undefined) delete process.env.AUTHORIZED_ADMIN_UID;
    else process.env.AUTHORIZED_ADMIN_UID = prevUid;
    if (prevEmail === undefined) delete process.env.AUTHORIZED_ADMIN_EMAIL;
    else process.env.AUTHORIZED_ADMIN_EMAIL = prevEmail;
    if (prevExpUid === undefined) delete process.env.EXPECTED_SUPER_ADMIN_UID;
    else process.env.EXPECTED_SUPER_ADMIN_UID = prevExpUid;
    if (prevExpEmail === undefined) delete process.env.EXPECTED_SUPER_ADMIN_EMAIL;
    else process.env.EXPECTED_SUPER_ADMIN_EMAIL = prevExpEmail;
  }
});

test('deducts purchased quantity from stock and notifies Admin Panel when a product reaches zero stock', async () => {
  const store = {
    profiles: new Map([['buyer-1', { name: 'Riya', email: 'riya@example.com', phone: '9876543210' }]]),
    addresses: new Map([
      [
        'addr-1',
        {
          name: 'Riya',
          phone: '9876543210',
          house: '12',
          line: 'Banjara Hills',
          area: '',
          landmark: '',
          city: 'Hyderabad',
          district: 'Hyderabad',
          state: 'Telangana',
          postal: '500034',
          country: 'India',
          label: 'Home',
        },
      ],
    ]),
    products: new Map([
      ['prod-cream', { name: 'Barrier Day Cream', pricePaise: 59900, stock: 3, active: true }],
    ]),
    orders: new Map(),
    adminNotifications: new Map(),
    adminAudit: new Map(),
  };

  const makeSnapshot = (colName, id, data) => ({
    id,
    exists: Boolean(data),
    data: () => data,
    get: key => (data ? data[key] : undefined),
    ref: { _col: colName, _id: id },
  });

  const applyPatch = (target, id, patch) => {
    const existing = target.get(id) ?? {};
    const next = { ...existing };
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && v.constructor?.name === 'IncrementTransform') {
        next[k] = (next[k] ?? 0) + (v.operand ?? 0);
      } else if (v && typeof v === 'object' && 'operand' in v && typeof v.operand === 'number') {
        next[k] = (next[k] ?? 0) + v.operand;
      } else {
        next[k] = v;
      }
    }
    target.set(id, next);
  };

  let seq = 0;
  const db = {
    collection(colName) {
      return {
        doc: (id = `auto-${++seq}`) => ({
          _col: colName,
          _id: id,
          async get() {
            const target = colName === 'addresses' ? store.addresses : store[colName];
            return makeSnapshot(colName, id, target?.get(id));
          },
          async set(val, opts) {
            const target = store[colName];
            const prev = target.get(id) ?? {};
            target.set(id, opts?.merge ? { ...prev, ...val } : val);
          },
          async update(patch) {
            applyPatch(store[colName], id, patch);
          },
          collection(subName) {
            return db.collection(subName);
          },
        }),
        where() { return this; },
        orderBy() { return this; },
        limit() { return this; },
        count() {
          return {
            async get() {
              return { data: () => ({ count: store[colName]?.size ?? 0 }) };
            },
          };
        },
        aggregate() {
          return {
            async get() {
              return { data: () => ({ totalPaise: 0 }) };
            },
          };
        },
        async get() {
          const map = store[colName] ?? new Map();
          return {
            docs: [...map.entries()].map(([docId, val]) => makeSnapshot(colName, docId, val)),
          };
        },
      };
    },
    async runTransaction(cb) {
      return cb({
        async get(ref) {
          return ref.get();
        },
        async getAll(...refs) {
          return Promise.all(refs.map(r => r.get()));
        },
        update(ref, patch) {
          applyPatch(store[ref._col], ref._id, patch);
        },
        create(ref, value) {
          store[ref._col].set(ref._id, {
            ...value,
            createdAt: { toMillis: () => 1_765_000_000_000 },
          });
        },
      });
    },
  };

  const auth = { uid: 'buyer-1', token: { email: 'riya@example.com' } };

  // Purchase 2 units out of 3 -> stock reduces to 1, no out-of-stock alert yet.
  const firstOrder = await createOrder(db, {
    auth,
    data: {
      requestId: '11111111-1111-4111-8111-111111111111',
      addressId: 'addr-1',
      paymentMethod: 'cod',
      items: [{ productId: 'prod-cream', quantity: 2 }],
    },
  });
  assert.equal(store.products.get('prod-cream').stock, 1);
  assert.equal(firstOrder.outOfStockProducts.length, 0);
  assert.equal(store.adminNotifications.size, 0);

  // Attempting to buy 2 when only 1 remains is rejected cleanly.
  await assert.rejects(
    () =>
      createOrder(db, {
        auth,
        data: {
          requestId: '22222222-2222-4222-8222-222222222222',
          addressId: 'addr-1',
          paymentMethod: 'cod',
          items: [{ productId: 'prod-cream', quantity: 2 }],
        },
      }),
    /only has 1 left in stock/i,
  );

  // Buying the final 1 unit reduces stock to 0 and triggers out-of-stock notification.
  const secondOrder = await createOrder(db, {
    auth,
    data: {
      requestId: '33333333-3333-4333-8333-333333333333',
      addressId: 'addr-1',
      paymentMethod: 'cod',
      items: [{ productId: 'prod-cream', quantity: 1 }],
    },
  });
  assert.equal(store.products.get('prod-cream').stock, 0);
  assert.equal(secondOrder.outOfStockProducts.length, 1);
  assert.equal(secondOrder.outOfStockProducts[0].productName, 'Barrier Day Cream');

  // Further purchases are blocked as out of stock.
  await assert.rejects(
    () =>
      createOrder(db, {
        auth,
        data: {
          requestId: '44444444-4444-4444-8444-444444444444',
          addressId: 'addr-1',
          paymentMethod: 'cod',
          items: [{ productId: 'prod-cream', quantity: 1 }],
        },
      }),
    /currently out of stock/i,
  );

  // Admin Panel reads active out-of-stock notification and can acknowledge/restock.
  const prevUid = process.env.AUTHORIZED_ADMIN_UID;
  const prevEmail = process.env.AUTHORIZED_ADMIN_EMAIL;
  const prevExpUid = process.env.EXPECTED_SUPER_ADMIN_UID;
  const prevExpEmail = process.env.EXPECTED_SUPER_ADMIN_EMAIL;
  process.env.AUTHORIZED_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.AUTHORIZED_ADMIN_EMAIL = 'admin@aromaglowv.in';
  process.env.EXPECTED_SUPER_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.EXPECTED_SUPER_ADMIN_EMAIL = 'admin@aromaglowv.in';
  try {
    const adminReq = {
      auth: {
        uid: process.env.AUTHORIZED_ADMIN_UID,
        token: { email: process.env.AUTHORIZED_ADMIN_EMAIL, email_verified: true, admin: true },
      },
      data: {},
    };
    const alertsBefore = await listAdminNotifications(db, adminReq);
    assert.equal(alertsBefore.unresolvedCount, 1);
    assert.equal(alertsBefore.unacknowledgedCount, 1);
    assert.equal(alertsBefore.notifications[0].productId, 'prod-cream');
    assert.match(alertsBefore.notifications[0].message, /out of stock/i);

    await acknowledgeAdminNotification(db, { ...adminReq, data: { notificationId: 'out_of_stock_prod-cream' } });
    const alertsAck = await listAdminNotifications(db, adminReq);
    assert.equal(alertsAck.unresolvedCount, 1);
    assert.equal(alertsAck.unacknowledgedCount, 0);

    // Restocking in Admin Inventory resolves the out-of-stock alert automatically.
    await setAdminInventory(db, { ...adminReq, data: { productId: 'prod-cream', stock: 12 } });
    assert.equal(store.products.get('prod-cream').stock, 12);
    const alertsRestocked = await listAdminNotifications(db, adminReq);
    assert.equal(alertsRestocked.unresolvedCount, 0);
    assert.equal(alertsRestocked.notifications[0].resolved, true);

    // Buying out again and cancelling restores stock & resolves the alert.
    await setAdminInventory(db, { ...adminReq, data: { productId: 'prod-cream', stock: 1 } });
    const thirdOrder = await createOrder(db, {
      auth,
      data: {
        requestId: '55555555-5555-4555-8555-555555555555',
        addressId: 'addr-1',
        paymentMethod: 'cod',
        items: [{ productId: 'prod-cream', quantity: 1 }],
      },
    });
    assert.equal(store.products.get('prod-cream').stock, 0);
    assert.equal((await listAdminNotifications(db, adminReq)).unresolvedCount, 1);

    await cancelCustomerOrder(db, {
      auth,
      data: { orderId: thirdOrder.orderId, reason: 'Changed mind' },
    });
    assert.equal((await listAdminNotifications(db, adminReq)).unresolvedCount, 0);
  } finally {
    if (prevUid === undefined) delete process.env.AUTHORIZED_ADMIN_UID;
    else process.env.AUTHORIZED_ADMIN_UID = prevUid;
    if (prevEmail === undefined) delete process.env.AUTHORIZED_ADMIN_EMAIL;
    else process.env.AUTHORIZED_ADMIN_EMAIL = prevEmail;
    if (prevExpUid === undefined) delete process.env.EXPECTED_SUPER_ADMIN_UID;
    else process.env.EXPECTED_SUPER_ADMIN_UID = prevExpUid;
    if (prevExpEmail === undefined) delete process.env.EXPECTED_SUPER_ADMIN_EMAIL;
    else process.env.EXPECTED_SUPER_ADMIN_EMAIL = prevExpEmail;
  }
});

function createQueryableMockDb(initialStore = {}) {
  const store = {
    products: new Map(),
    categories: new Map(),
    orders: new Map(),
    profiles: new Map(),
    productReviews: new Map(),
    adminAudit: new Map(),
    adminNotifications: new Map(),
    ...initialStore,
  };
  let seq = 0;
  let ts = 1_765_000_000_000;

  const resolveSentinels = obj => {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && v.constructor?.name === 'ServerTimestampTransform') {
        const currentTs = ++ts;
        out[k] = { toMillis: () => currentTs, toDate: () => new Date(currentTs) };
      } else {
        out[k] = v;
      }
    }
    return out;
  };

  const applyPatch = (colMap, docId, patch, merge = true) => {
    const resolved = resolveSentinels(patch);
    const prev = merge ? (colMap.get(docId) ?? {}) : {};
    colMap.set(docId, { ...prev, ...resolved });
  };

  const makeSnap = (colName, id, data) => ({
    id,
    exists: Boolean(data),
    data: () => data,
    get: key => (data ? data[key] : undefined),
    ref: { _col: colName, _id: id },
  });

  const makeQuery = (colName, filters = []) => ({
    where(field, op, value) {
      return makeQuery(colName, [...filters, { field, op, value }]);
    },
    orderBy() { return this; },
    limit() { return this; },
    count() {
      return {
        async get() {
          const snap = await makeQuery(colName, filters).get();
          return { data: () => ({ count: snap.docs.length }) };
        },
      };
    },
    aggregate() {
      return {
        async get() {
          return { data: () => ({ totalPaise: 0 }) };
        },
      };
    },
    async get() {
      const colMap = store[colName] ?? new Map();
      const matched = [...colMap.entries()].filter(([, doc]) =>
        filters.every(f => (f.op === '==' ? doc?.[f.field] === f.value : true)),
      );
      return {
        docs: matched.map(([docId, val]) => makeSnap(colName, docId, val)),
      };
    },
  });

  const db = {
    store,
    collection(colName) {
      if (!store[colName]) store[colName] = new Map();
      return {
        ...makeQuery(colName),
        doc(id = `auto-${++seq}`) {
          return {
            id,
            _col: colName,
            _id: id,
            async get() {
              return makeSnap(colName, id, store[colName].get(id));
            },
            async set(val, opts) {
              applyPatch(store[colName], id, val, Boolean(opts?.merge));
            },
            async update(patch) {
              applyPatch(store[colName], id, patch, true);
            },
          };
        },
      };
    },
    batch() {
      const ops = [];
      return {
        create(ref, data) {
          ops.push(() => applyPatch(store[ref._col], ref._id, data, false));
        },
        set(ref, data, opts) {
          ops.push(() => applyPatch(store[ref._col], ref._id, data, Boolean(opts?.merge)));
        },
        update(ref, patch) {
          ops.push(() => applyPatch(store[ref._col], ref._id, patch, true));
        },
        async commit() {
          for (const op of ops) op();
        },
      };
    },
  };
  return db;
}

test('saveAdminProduct persists normalized ingredients and howToUse, preserving both when omitted on edit', async () => {
  const db = createQueryableMockDb();
  const prevUid = process.env.AUTHORIZED_ADMIN_UID;
  const prevEmail = process.env.AUTHORIZED_ADMIN_EMAIL;
  const prevExpUid = process.env.EXPECTED_SUPER_ADMIN_UID;
  const prevExpEmail = process.env.EXPECTED_SUPER_ADMIN_EMAIL;
  process.env.AUTHORIZED_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.AUTHORIZED_ADMIN_EMAIL = 'admin@aromaglowv.in';
  process.env.EXPECTED_SUPER_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.EXPECTED_SUPER_ADMIN_EMAIL = 'admin@aromaglowv.in';

  try {
    const adminAuth = {
      uid: process.env.AUTHORIZED_ADMIN_UID,
      token: { email: process.env.AUTHORIZED_ADMIN_EMAIL, email_verified: true, admin: true },
    };

    const created = await saveAdminProduct(db, {
      auth: adminAuth,
      data: {
        name: 'Saffron Glow Serum',
        description: 'Brightening daily drops.',
        pricePaise: 44900,
        weightGrams: 30,
        stock: 10,
        active: true,
        categoryId: null,
        ingredients: ' Saffron Extract, Niacinamide\nsaffron extract; Vitamin C ',
        howToUse: '  Apply 2-3 drops gently morning and night.  ',
      },
    });

    const listAfterCreate = await listAdminProducts(db, { auth: adminAuth, data: {} });
    assert.equal(listAfterCreate.data.length, 1);
    assert.deepEqual(listAfterCreate.data[0].ingredients, [
      'Saffron Extract',
      'Niacinamide',
      'Vitamin C',
    ]);
    assert.equal(listAfterCreate.data[0].howToUse, 'Apply 2-3 drops gently morning and night.');

    // Updating price without supplying ingredients or howToUse keeps existing values intact.
    await saveAdminProduct(db, {
      auth: adminAuth,
      data: {
        id: created.id,
        name: 'Saffron Glow Serum',
        description: 'Brightening daily drops.',
        pricePaise: 49900,
        weightGrams: 30,
        stock: 10,
        active: true,
        categoryId: null,
      },
    });

    const listAfterEdit = await listAdminProducts(db, { auth: adminAuth, data: {} });
    assert.equal(listAfterEdit.data.length, 1);
    assert.deepEqual(listAfterEdit.data[0].ingredients, [
      'Saffron Extract',
      'Niacinamide',
      'Vitamin C',
    ]);
    assert.equal(listAfterEdit.data[0].howToUse, 'Apply 2-3 drops gently morning and night.');

    // Public storefront catalog snapshot includes ingredients and howToUse/directions too.
    const catalog = await fetchPublicCatalogSnapshot(db);
    assert.deepEqual(catalog.products[0].ingredients, [
      'Saffron Extract',
      'Niacinamide',
      'Vitamin C',
    ]);
    assert.equal(catalog.products[0].howToUse, 'Apply 2-3 drops gently morning and night.');
    assert.equal(catalog.products[0].directions, 'Apply 2-3 drops gently morning and night.');
  } finally {
    if (prevUid === undefined) delete process.env.AUTHORIZED_ADMIN_UID;
    else process.env.AUTHORIZED_ADMIN_UID = prevUid;
    if (prevEmail === undefined) delete process.env.AUTHORIZED_ADMIN_EMAIL;
    else process.env.AUTHORIZED_ADMIN_EMAIL = prevEmail;
    if (prevExpUid === undefined) delete process.env.EXPECTED_SUPER_ADMIN_UID;
    else process.env.EXPECTED_SUPER_ADMIN_UID = prevExpUid;
    if (prevExpEmail === undefined) delete process.env.EXPECTED_SUPER_ADMIN_EMAIL;
    else process.env.EXPECTED_SUPER_ADMIN_EMAIL = prevExpEmail;
  }
});

test('only verified buyers can submit reviews and saved reviews display to other users', async () => {
  const db = createQueryableMockDb({
    products: new Map([
      [
        'prod-serum',
        {
          name: 'Vita Glow Radiance Cream',
          active: true,
          pricePaise: 35900,
          stock: 15,
          ingredients: ['Vitamin C', 'Niacinamide'],
        },
      ],
    ]),
    profiles: new Map([
      ['buyer-1', { name: 'Ananya Sharma' }],
      ['nonbuyer-1', { name: 'Rohan Kumar' }],
    ]),
    orders: new Map([
      [
        'ord-unpaid-cf',
        {
          customerId: 'unpaid-cf-user',
          orderNumber: 'ORD-CF-01',
          paymentMethod: 'cashfree',
          paymentStatus: 'pending',
          status: 'placed',
          items: [{ productId: 'prod-serum', quantity: 1 }],
        },
      ],
      [
        'ord-cancelled',
        {
          customerId: 'cancelled-user',
          orderNumber: 'ORD-CAN-01',
          paymentMethod: 'cod',
          paymentStatus: 'pending',
          status: 'cancelled',
          items: [{ productId: 'prod-serum', quantity: 1 }],
        },
      ],
      [
        'ord-valid-buyer',
        {
          customerId: 'buyer-1',
          orderNumber: 'ORD-AG-101',
          paymentMethod: 'cashfree',
          paymentStatus: 'paid',
          status: 'delivered',
          items: [{ productId: 'prod-serum', quantity: 1 }],
        },
      ],
    ]),
  });

  // Non-buyer, cancelled buyer, and unpaid Cashfree buyer are blocked.
  for (const uid of ['nonbuyer-1', 'cancelled-user', 'unpaid-cf-user']) {
    const view = await listProductReviews(db, { productId: 'prod-serum', uid });
    assert.equal(view.canReview, false);
    await assert.rejects(
      () =>
        submitProductReview(db, {
          auth: { uid, token: {} },
          data: {
            productId: 'prod-serum',
            rating: 5,
            comment: 'Tried to review without valid purchase.',
          },
        }),
      err => err?.code === 'permission-denied',
    );
  }

  // Verified buyer can check eligibility, post a review, and update it cleanly.
  const buyerViewBefore = await listProductReviews(db, {
    productId: 'prod-serum',
    uid: 'buyer-1',
  });
  assert.equal(buyerViewBefore.canReview, true);

  const submitted = await submitProductReview(db, {
    auth: { uid: 'buyer-1', token: {} },
    data: {
      productId: 'prod-serum',
      rating: 5,
      comment: 'Absorbs super fast and gave noticeable glow in two weeks.',
    },
  });
  assert.equal(submitted.reviewCount, 1);
  assert.equal(submitted.averageRating, 5);
  assert.equal(submitted.review.authorName, 'Ananya Sharma');
  assert.equal(submitted.review.verifiedPurchase, true);
  assert.equal(db.store.products.get('prod-serum').ratingAverage, 5);
  assert.equal(db.store.products.get('prod-serum').reviewCount, 1);

  // Updating the same buyer review updates the existing review rather than duplicating.
  const updated = await submitProductReview(db, {
    auth: { uid: 'buyer-1', token: {} },
    data: {
      productId: 'prod-serum',
      rating: 4,
      comment: 'Great glow and gentle daily texture.',
    },
  });
  assert.equal(updated.reviewCount, 1);
  assert.equal(updated.averageRating, 4);
  assert.equal(updated.review.comment, 'Great glow and gentle daily texture.');

  // Another user and an unauthenticated visitor can both read the saved review, without canReview.
  const otherUserView = await listProductReviews(db, {
    productId: 'prod-serum',
    uid: 'nonbuyer-1',
  });
  assert.equal(otherUserView.canReview, false);
  assert.equal(otherUserView.reviews.length, 1);
  assert.equal(otherUserView.reviews[0].authorName, 'Ananya Sharma');
  assert.equal(otherUserView.reviews[0].comment, 'Great glow and gentle daily texture.');

  const guestView = await listProductReviews(db, { productId: 'prod-serum' });
  assert.equal(guestView.canReview, false);
  assert.equal(guestView.reviews.length, 1);
  assert.equal(guestView.averageRating, 4);
});

test('receiveImage allows JSON saveAdminProduct requests and multipart payloads with long ingredients', async () => {
  const app = express();
  app.use(express.json({ limit: '16kb', strict: true }));
  app.post('/save', receiveImage(), (req, res) => {
    const raw = typeof req.body?.payload === 'string' ? JSON.parse(req.body.payload) : req.body;
    res.json({ ingredients: raw?.ingredients ?? [] });
  });

  const server = app.listen(0);
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const jsonRes = await fetch(`${baseUrl}/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test Cream', ingredients: ['Niacinamide', 'Ceramides'] }),
    });
    assert.equal(jsonRes.status, 200);
    assert.deepEqual((await jsonRes.json()).ingredients, ['Niacinamide', 'Ceramides']);

    const form = new FormData();
    const longList = Array.from({ length: 40 }, (_, i) => `Botanical Extract ${i + 1} `.repeat(3).trim());
    form.append('payload', JSON.stringify({ name: 'Test Serum', ingredients: longList }));
    const mpRes = await fetch(`${baseUrl}/save`, { method: 'POST', body: form });
    assert.equal(mpRes.status, 200);
    assert.equal((await mpRes.json()).ingredients.length, 40);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('cashfree orders stay hidden and do not deduct stock until payment succeeds', async () => {
  const db = createQueryableMockDb({
    products: new Map([
      ['prod-sun', { name: 'Glowv Sunscreen', active: true, pricePaise: 39900, stock: 2 }],
    ]),
    profiles: new Map([
      ['cust-cf-1', { name: 'Neha Rao', email: 'neha@example.com', phone: '9876543210' }],
    ]),
    profiles_sub_addresses: new Map([
      [
        'addr-cf-1',
        {
          name: 'Neha Rao',
          phone: '9876543210',
          house: '42',
          line: 'Jubilee Hills',
          area: '',
          landmark: '',
          city: 'Hyderabad',
          district: 'Hyderabad',
          state: 'Telangana',
          postal: '500033',
          country: 'India',
        },
      ],
    ]),
  });

  // Add transactional & count/aggregate support onto the mock DB for order lifecycle assertions.
  const origCollection = db.collection.bind(db);
  db.collection = colName => {
    const col = origCollection(colName);
    const origDoc = col.doc.bind(col);
    col.doc = id => {
      const ref = origDoc(id);
      if (colName === 'profiles' && id === 'cust-cf-1') {
        ref.collection = subName => db.collection(`profiles_sub_${subName}`);
      }
      return ref;
    };
    return col;
  };
  db.runTransaction = async cb =>
    cb({
      async get(ref) {
        return typeof ref.get === 'function'
          ? ref.get()
          : db.collection(ref._col).doc(ref._id).get();
      },
      async getAll(...refs) {
        return Promise.all(
          refs.map(r => (typeof r.get === 'function' ? r.get() : db.collection(r._col).doc(r._id).get())),
        );
      },
      create(ref, data) {
        const prevMap = db.store[ref._col] ?? new Map();
        db.store[ref._col] = prevMap;
        prevMap.set(ref._id, {
          ...data,
          createdAt: { toMillis: () => 1_765_000_000_000, toDate: () => new Date(1_765_000_000_000) },
        });
      },
      update(ref, patch) {
        const colMap = db.store[ref._col];
        const prev = colMap.get(ref._id) ?? {};
        const next = { ...prev };
        for (const [k, v] of Object.entries(patch)) {
          if (v && typeof v === 'object' && 'operand' in v && typeof v.operand === 'number') {
            next[k] = (next[k] ?? 0) + v.operand;
          } else {
            next[k] = v;
          }
        }
        colMap.set(ref._id, next);
      },
    });

  const customerAuth = { uid: 'cust-cf-1', token: { email: 'neha@example.com' } };
  const created = await createOrder(db, {
    auth: customerAuth,
    data: {
      requestId: '77777777-7777-4777-8777-777777777777',
      addressId: 'addr-cf-1',
      paymentMethod: 'cashfree',
      items: [{ productId: 'prod-sun', quantity: 2 }],
    },
  });

  // Unpaid Cashfree session must NOT deduct stock or raise out-of-stock alerts yet.
  assert.equal(db.store.products.get('prod-sun').stock, 2);
  assert.equal(db.store.adminNotifications.size, 0);
  assert.equal(db.store.orders.get(created.orderId).paymentStatus, 'pending');
  assert.equal(db.store.orders.get(created.orderId).stockDeducted, false);

  const prevUid = process.env.AUTHORIZED_ADMIN_UID;
  const prevEmail = process.env.AUTHORIZED_ADMIN_EMAIL;
  const prevExpUid = process.env.EXPECTED_SUPER_ADMIN_UID;
  const prevExpEmail = process.env.EXPECTED_SUPER_ADMIN_EMAIL;
  process.env.AUTHORIZED_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.AUTHORIZED_ADMIN_EMAIL = 'admin@aromaglowv.in';
  process.env.EXPECTED_SUPER_ADMIN_UID = 'S2N5V8qR2mX4tK9pL1zC3wY7hJ62';
  process.env.EXPECTED_SUPER_ADMIN_EMAIL = 'admin@aromaglowv.in';

  try {
    const adminReq = {
      auth: {
        uid: process.env.AUTHORIZED_ADMIN_UID,
        token: { email: process.env.AUTHORIZED_ADMIN_EMAIL, email_verified: true, admin: true },
      },
      data: {},
    };

    // Unpaid Cashfree session is hidden from Admin Orders & Dashboard totals.
    assert.equal((await listAdminOrders(db, adminReq)).length, 0);
    const dashUnpaid = await getAdminDashboard(db, adminReq);
    assert.equal(dashUnpaid.totalOrders, 0);
    assert.equal(dashUnpaid.recentOrders.length, 0);

    // Gateway still pending -> remains hidden and stock untouched.
    const orderSnap = await db.collection('orders').doc(created.orderId).get();
    const pendingRes = await verifyAndMarkCashfreeOrderPaid(
      db,
      orderSnap,
      { baseUrl: 'https://sandbox.cashfree.com/pg', appId: 'a', secretKey: 's' },
      async () => ({
        ok: true,
        json: async () => ({
          order_id: created.orderNumber,
          order_amount: 798,
          order_currency: 'INR',
          order_status: 'ACTIVE',
        }),
      }),
    );
    assert.equal(pendingRes, 'pending');
    assert.equal(db.store.products.get('prod-sun').stock, 2);
    assert.equal((await listAdminOrders(db, adminReq)).length, 0);

    // Gateway confirms PAID -> marks paid, deducts stock, notifies out-of-stock, and shows in Admin Orders!
    const paidRes = await verifyAndMarkCashfreeOrderPaid(
      db,
      orderSnap,
      { baseUrl: 'https://sandbox.cashfree.com/pg', appId: 'a', secretKey: 's' },
      async () => ({
        ok: true,
        json: async () => ({
          order_id: created.orderNumber,
          order_amount: 798,
          order_currency: 'INR',
          order_status: 'PAID',
        }),
      }),
    );
    assert.equal(paidRes, 'paid');
    assert.equal(db.store.products.get('prod-sun').stock, 0);
    assert.equal(db.store.adminNotifications.size, 1);
    assert.equal((await listAdminOrders(db, adminReq)).length, 1);
    const dashPaid = await getAdminDashboard(db, adminReq);
    assert.equal(dashPaid.totalOrders, 1);
    assert.equal(dashPaid.recentOrders.length, 1);
  } finally {
    if (prevUid === undefined) delete process.env.AUTHORIZED_ADMIN_UID;
    else process.env.AUTHORIZED_ADMIN_UID = prevUid;
    if (prevEmail === undefined) delete process.env.AUTHORIZED_ADMIN_EMAIL;
    else process.env.AUTHORIZED_ADMIN_EMAIL = prevEmail;
    if (prevExpUid === undefined) delete process.env.EXPECTED_SUPER_ADMIN_UID;
    else process.env.EXPECTED_SUPER_ADMIN_UID = prevExpUid;
    if (prevExpEmail === undefined) delete process.env.EXPECTED_SUPER_ADMIN_EMAIL;
    else process.env.EXPECTED_SUPER_ADMIN_EMAIL = prevExpEmail;
  }
});
