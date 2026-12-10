import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createOrder, ensureOrderProfileAndAddress } from '../functions/shop.js';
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
const { getAdminDashboard, listAdminOrders } = await import('../functions/admin.js');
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
