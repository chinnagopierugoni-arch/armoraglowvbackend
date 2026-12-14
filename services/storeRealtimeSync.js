import 'dotenv/config';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ApiError } from '../middleware/errorHandler.js';

const ADMIN_TICKET_TTL_MS = 5 * 60 * 1000;
const runtimeFallbackSecret = randomBytes(32).toString('hex');
const isNodeTest = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';

function streamSecret() {
  const configured =
    process.env.OTP_SESSION_SECRET?.trim() ||
    process.env.APITXT_AUTH_KEY?.trim() ||
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64?.trim();
  const base = configured || runtimeFallbackSecret;
  return createHash('sha256').update(`aromaglow-store-realtime-v1:${base}`).digest();
}

export function serializeFirestoreValue(value) {
  if (value === null || value === undefined) return value;
  if (typeof value?.toDate === 'function') {
    try {
      return value.toDate().toISOString();
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    return value.map(serializeFirestoreValue);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = serializeFirestoreValue(v);
    }
    return out;
  }
  return value;
}

export async function fetchPublicCatalogSnapshot(db) {
  const [prodSnap, catSnap] = await Promise.all([
    db.collection('products').where('active', '==', true).limit(100).get(),
    db.collection('categories').orderBy('name').limit(100).get().catch(() => ({ docs: [] })),
  ]);

  const products = prodSnap.docs
    .map(doc => {
      const data = serializeFirestoreValue(doc.data() ?? {});
      return {
        id: doc.id,
        ...data,
      };
    })
    .sort((a, b) => {
      const aTime = Date.parse(a.updatedAt ?? a.createdAt ?? '') || 0;
      const bTime = Date.parse(b.updatedAt ?? b.createdAt ?? '') || 0;
      if (aTime !== bTime) return bTime - aTime;
      return String(a.name ?? '').localeCompare(String(b.name ?? ''));
    });

  const categories = catSnap.docs.map(doc => {
    const data = doc.data() ?? {};
    return {
      id: doc.id,
      name: String(data.name ?? doc.id).trim() || doc.id,
      slug: String(data.slug ?? doc.id).trim() || doc.id,
    };
  });

  return {
    products,
    categories,
    updatedAtMs: Date.now(),
  };
}

export function issueAdminStreamTicket(uid) {
  if (typeof uid !== 'string' || !uid.trim()) {
    throw new ApiError(401, 'Administrator authentication required.');
  }
  const now = Date.now();
  const payloadB64 = Buffer.from(
    JSON.stringify({
      sub: uid,
      scope: 'admin-stream',
      iat: now,
      exp: now + ADMIN_TICKET_TTL_MS,
    }),
    'utf8',
  ).toString('base64url');
  const sigB64 = createHmac('sha256', streamSecret()).update(payloadB64).digest('base64url');
  return {
    ticket: `${payloadB64}.${sigB64}`,
    expiresInMs: ADMIN_TICKET_TTL_MS,
  };
}

export function verifyAdminStreamTicket(ticket) {
  if (typeof ticket !== 'string' || !ticket.includes('.')) {
    throw new ApiError(401, 'Invalid admin stream ticket.');
  }
  const [payloadB64, sigB64] = ticket.split('.');
  if (!payloadB64 || !sigB64) {
    throw new ApiError(401, 'Invalid admin stream ticket.');
  }
  const expectedSig = createHmac('sha256', streamSecret()).update(payloadB64).digest();
  let providedSig;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    throw new ApiError(401, 'Invalid admin stream ticket.');
  }
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    throw new ApiError(401, 'Invalid admin stream ticket.');
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new ApiError(401, 'Invalid admin stream ticket.');
  }
  if (
    !claims ||
    claims.scope !== 'admin-stream' ||
    typeof claims.sub !== 'string' ||
    !claims.exp ||
    claims.exp <= Date.now()
  ) {
    throw new ApiError(401, 'Admin stream ticket expired.');
  }
  return { uid: claims.sub };
}

export class StoreRealtimeHub {
  constructor() {
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(400);
    this._watching = false;
    this._unsubs = [];
    this._retryTimer = null;
    this._catalogTimer = null;
    this._ordersTimer = null;
    this._cachedCatalog = null;
    this._db = null;
  }

  subscribePublicCatalog(listener) {
    this.emitter.on('public:catalog', listener);
    return () => this.emitter.off('public:catalog', listener);
  }

  subscribeAdmin(listener) {
    this.emitter.on('admin:update', listener);
    return () => this.emitter.off('admin:update', listener);
  }

  subscribeCustomerOrders(uid, listener) {
    if (typeof uid !== 'string' || !uid.trim()) return () => {};
    const channel = `customer:orders:${uid}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  notifyCustomerOrdersChanged(uid, meta = {}) {
    if (typeof uid !== 'string' || !uid.trim()) return;
    this.emitter.emit(`customer:orders:${uid}`, {
      ...meta,
      updatedAtMs: Date.now(),
    });
  }

  getCachedCatalog() {
    return this._cachedCatalog;
  }

  async refreshAndBroadcastCatalog(db = this._db) {
    if (!db) return null;
    try {
      const snapshot = await fetchPublicCatalogSnapshot(db);
      this._cachedCatalog = snapshot;
      this.emitter.emit('public:catalog', snapshot);
      return snapshot;
    } catch {
      return null;
    }
  }

  notifyCatalogChanged(db = this._db) {
    this.emitter.emit('admin:update', { topic: 'catalog', updatedAtMs: Date.now() });
    if (!db) return;
    if (this._catalogTimer) clearTimeout(this._catalogTimer);
    this._catalogTimer = setTimeout(() => {
      this._catalogTimer = null;
      void this.refreshAndBroadcastCatalog(db);
    }, 120);
  }

  notifyOrdersChanged(meta = {}) {
    if (this._ordersTimer) clearTimeout(this._ordersTimer);
    this._ordersTimer = setTimeout(() => {
      this._ordersTimer = null;
      this.emitter.emit('admin:update', {
        topic: 'orders',
        ...meta,
        updatedAtMs: Date.now(),
      });
    }, 80);
  }

  notifyNotificationsChanged(meta = {}) {
    this.emitter.emit('admin:update', {
      topic: 'notifications',
      ...meta,
      updatedAtMs: Date.now(),
    });
  }

  notifyOutOfStock({ orderNumber, products = [] } = {}) {
    this.notifyNotificationsChanged({
      type: 'out_of_stock',
      orderNumber: orderNumber ?? null,
      products,
    });
  }

  startWatchers(db) {
    if (isNodeTest || this._watching || !db || typeof db.collection !== 'function') return;
    this._db = db;
    this._watching = true;

    const attach = () => {
      this._stopWatchListeners();
      let firstProducts = true;
      let firstCategories = true;
      let firstOrders = true;

      try {
        const unsubProducts = db
          .collection('products')
          .where('active', '==', true)
          .onSnapshot(
            () => {
              if (firstProducts && this._cachedCatalog) {
                firstProducts = false;
                return;
              }
              firstProducts = false;
              this.notifyCatalogChanged(db);
            },
            () => {
              this._scheduleRewatch();
            },
          );

        const unsubCategories = db
          .collection('categories')
          .onSnapshot(
            () => {
              if (firstCategories) {
                firstCategories = false;
                return;
              }
              this.notifyCatalogChanged(db);
            },
            () => {
              this._scheduleRewatch();
            },
          );

        const unsubOrders = db
          .collection('orders')
          .orderBy('createdAt', 'desc')
          .limit(50)
          .onSnapshot(
            snapshot => {
              if (firstOrders) {
                firstOrders = false;
                return;
              }
              const customerIds = new Set();
              let hasVisibleOrderChange = false;
              if (typeof snapshot.docChanges === 'function') {
                for (const change of snapshot.docChanges()) {
                  const docData = change.doc?.data?.();
                  if (docData?.paymentMethod === 'cashfree' && docData?.paymentStatus !== 'paid') {
                    continue;
                  }
                  hasVisibleOrderChange = true;
                  const cid = docData?.customerId;
                  if (typeof cid === 'string' && cid) customerIds.add(cid);
                }
              } else {
                hasVisibleOrderChange = true;
              }
              for (const cid of customerIds) {
                this.notifyCustomerOrdersChanged(cid);
              }
              if (hasVisibleOrderChange) {
                this.notifyOrdersChanged();
              }
            },
            () => {
              this._scheduleRewatch();
            },
          );

        const unsubNotifications = db
          .collection('adminNotifications')
          .limit(50)
          .onSnapshot(
            snapshot => {
              if (!snapshot) return;
              this.notifyNotificationsChanged({ source: 'firestore' });
            },
            () => {},
          );

        this._unsubs = [unsubProducts, unsubCategories, unsubOrders, unsubNotifications];
      } catch {
        this._watching = false;
      }
    };

    attach();
  }

  _stopWatchListeners() {
    for (const unsub of this._unsubs) {
      try {
        unsub?.();
      } catch {}
    }
    this._unsubs = [];
  }

  _scheduleRewatch() {
    if (isNodeTest || !this._db || this._retryTimer) return;
    this._stopWatchListeners();
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this._watching = false;
      this.startWatchers(this._db);
    }, 10_000);
  }

  stop() {
    if (this._retryTimer) clearTimeout(this._retryTimer);
    if (this._catalogTimer) clearTimeout(this._catalogTimer);
    if (this._ordersTimer) clearTimeout(this._ordersTimer);
    this._retryTimer = null;
    this._catalogTimer = null;
    this._ordersTimer = null;
    this._stopWatchListeners();
    this._watching = false;
  }
}

export const storeRealtimeHub = new StoreRealtimeHub();
