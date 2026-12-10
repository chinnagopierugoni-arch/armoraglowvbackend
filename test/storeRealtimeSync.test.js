import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import {
  cancelCustomerOrder,
  createOrder,
  ensureOrderProfileAndAddress,
} from '../functions/shop.js';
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
