import assert from 'node:assert/strict';
import test from 'node:test';
import {
  StoreRealtimeHub,
  fetchPublicCatalogSnapshot,
  issueAdminStreamTicket,
  verifyAdminStreamTicket,
} from '../services/storeRealtimeSync.js';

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
