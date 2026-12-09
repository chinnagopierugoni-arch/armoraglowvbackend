import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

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
  assignShiprocketAwbForAdmin,
  createShiprocketOrderForAdmin,
  generateShiprocketLabelForAdmin,
  listAdminOrders,
} = await import('./admin.js');
hooks.deregister();

const adminUid = 'synthetic-admin-uid';
const adminEmail = 'synthetic-admin@example.test';

async function withAdminEnvironment(callback) {
  const settings = {
    AUTHORIZED_ADMIN_EMAIL: adminEmail,
    AUTHORIZED_ADMIN_UID: adminUid,
    EXPECTED_SUPER_ADMIN_EMAIL: adminEmail,
    EXPECTED_SUPER_ADMIN_UID: adminUid,
  };
  const previous = Object.fromEntries(
    Object.keys(settings).map(key => [key, process.env[key]])
  );

  Object.assign(process.env, settings);

  try {
    return await callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function createDb(orderRecords, products) {
  const productReads = [];
  const db = {
    collection(name) {
      if (name === 'orders') {
        return {
          orderBy() { return this; },
          limit() { return this; },
          async get() {
            return {
              docs: orderRecords.map(({ id, data }) => ({
                id,
                data: () => data,
              })),
            };
          },
        };
      }

      if (name === 'products') {
        return {
          doc(id) {
            productReads.push(id);
            return {
              async get() {
                const product = products.get(id);
                return {
                  exists: product !== undefined,
                  id,
                  data: () => product,
                };
              },
            };
          },
        };
      }

      throw new Error(`Unexpected collection: ${name}`);
    },
  };

  return { db, productReads };
}

const bookingOrderId = 'a'.repeat(64);
const verifiedPickupLocations = [{
  id: 1,
  name: 'virat nagar',
  postcode: '523002',
  city: 'Ongole',
  state: 'Andhra Pradesh',
  active: true,
}];

function createBookingOrder(overrides = {}) {
  return {
    orderNumber: 'AG-0123456789ABCDEF',
    status: 'packed',
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    paymentVerified: true,
    totalPaise: 14900,
    createdAt: { toDate: () => new Date('2026-11-30T12:00:00.000Z') },
    customerSnapshot: {
      name: 'Maya Chen',
      email: 'maya@example.test',
      phone: '9876543210',
    },
    shippingAddress: {
      name: 'Maya Chen',
      phone: '9876543210',
      house: '12',
      line: 'Main Street',
      area: 'Central',
      landmark: 'Near Park',
      city: 'Ongole',
      district: 'Prakasam',
      state: 'Andhra Pradesh',
      postal: '523001',
      country: 'India',
    },
    items: [{
      productId: 'product_1',
      name: 'Face Wash',
      quantity: 1,
      unitPricePaise: 14900,
      weightGrams: 250,
    }],
    ...overrides,
  };
}

function createBookingRequest(data = {}) {
  return {
    auth: {
      uid: adminUid,
      token: {
        admin: true,
        email: adminEmail,
        email_verified: true,
      },
    },
    data: {
      orderId: bookingOrderId,
      weightKg: 1.25,
      lengthCm: 20,
      breadthCm: 15,
      heightCm: 10,
      ...data,
    },
  };
}

function createAwbRequest(data = {}) {
  return {
    auth: {
      uid: adminUid,
      token: {
        admin: true,
        email: adminEmail,
        email_verified: true,
      },
    },
    data: {
      orderId: bookingOrderId,
      ...data,
    },
  };
}

function createLabelRequest(data = {}) {
  return {
    auth: {
      uid: adminUid,
      token: {
        admin: true,
        email: adminEmail,
        email_verified: true,
      },
    },
    data: {
      orderId: bookingOrderId,
      ...data,
    },
  };
}

function createShiprocketBookedOrder(
  shiprocketOverrides = {},
  orderOverrides = {},
) {
  return {
    ...createBookingOrder(orderOverrides),
    tracking: {
      existingTrackingField: 'preserve-tracking',
      shiprocket: {
        existingShiprocketField: 'preserve-shiprocket',
        orderCreationStatus: 'created',
        shiprocketOrderId: '12345',
        shipmentId: '67890',
        ...shiprocketOverrides,
      },
    },
  };
}

function createBookingDb(orderData) {
  const orderRef = { id: bookingOrderId };
  const audits = [];
  let transactionQueue = Promise.resolve();
  const db = {
    collection(name) {
      return {
        doc: () => name === 'orders' ? orderRef : { id: `audit-${audits.length}` },
      };
    },
    runTransaction(callback) {
      const current = transactionQueue.then(async () => {
        const writes = [];
        const transaction = {
          get: async () => ({
            exists: orderData !== null,
            data: () => orderData,
            get: key => orderData?.[key],
          }),
          update: (_ref, value) => writes.push({ type: 'update', value }),
          create: (_ref, value) => writes.push({ type: 'create', value }),
        };
        const result = await callback(transaction);
        for (const write of writes) {
          if (write.type === 'update') Object.assign(orderData, write.value);
          else audits.push(write.value);
        }
        return result;
      });
      transactionQueue = current.catch(() => {});
      return current;
    },
  };

  return { db, orderData, audits };
}

function successfulShiprocketOrder() {
  return { order_id: 12345, shipment_id: 67890 };
}

function successfulShiprocketAwb(data = {}) {
  return {
    awb_assign_status: 1,
    response: {
      data: {
        shipment_id: 67890,
        order_id: 12345,
        awb_code: '321055706540',
        courier_name: 'Amazon Surface',
        courier_company_id: 142,
        ...data,
      },
    },
  };
}

function successfulShiprocketLabel(data = {}) {
  return {
    label_created: 1,
    label_url: 'https://labels.example.test/shipping-label.pdf',
    ...data,
  };
}

test('enriches older order items while preserving snapshot and missing-product weights', async () => {
  await withAdminEnvironment(async () => {
    const oldOrder = {
      id: 'old-order',
      data: {
        items: [
          { productId: 'current-product', quantity: 1, unitPricePaise: 14900 },
          { productId: 'missing-product', quantity: 2, weightGrams: 0 },
          { productId: 'current-product', quantity: 3, weightGrams: null },
        ],
        totalPaise: 44700,
      },
    };
    const snapshotOrder = {
      id: 'snapshot-order',
      data: {
        items: [
          { productId: 'current-product', quantity: 1, weightGrams: 275 },
        ],
      },
    };
    const { db, productReads } = createDb(
      [oldOrder, snapshotOrder],
      new Map([['current-product', { weightGrams: 350 }]])
    );

    const result = await listAdminOrders(db, {
      auth: {
        uid: adminUid,
        token: {
          admin: true,
          email: adminEmail,
          email_verified: true,
        },
      },
    });

    assert.deepEqual(
      result[0].items.map(item => item.weightGrams),
      [350, null, 350]
    );
    assert.equal(result[0].items[0].unitPricePaise, 14900);
    assert.equal(result[0].totalPaise, 44700);
    assert.equal(result[1].items[0].weightGrams, 275);
    assert.deepEqual(productReads, ['current-product', 'missing-product']);
    assert.equal(oldOrder.data.items[0].weightGrams, undefined);
  });
});

test('requires verified payment before creating a prepaid Shiprocket order', async () => {
  await withAdminEnvironment(async () => {
    for (const payment of [
      { paymentStatus: 'pending', paymentVerified: true },
      { paymentStatus: 'paid', paymentVerified: false },
    ]) {
      const { db } = createBookingDb(createBookingOrder(payment));
      let remoteCalls = 0;

      await assert.rejects(
        createShiprocketOrderForAdmin(db, createBookingRequest(), {
          getPickupLocations: async () => verifiedPickupLocations,
          createRemoteOrder: async () => {
            remoteCalls += 1;
            return successfulShiprocketOrder();
          },
        }),
        error => error.code === 'failed-precondition' && /verified payment/.test(error.message),
      );
      assert.equal(remoteCalls, 0);
    }
  });
});

test('requires the order to be packed before Shiprocket creation', async () => {
  await withAdminEnvironment(async () => {
    const { db } = createBookingDb(createBookingOrder({ status: 'processing' }));
    let remoteCalls = 0;

    await assert.rejects(
      createShiprocketOrderForAdmin(db, createBookingRequest(), {
        getPickupLocations: async () => verifiedPickupLocations,
        createRemoteOrder: async () => {
          remoteCalls += 1;
          return successfulShiprocketOrder();
        },
      }),
      error => error.code === 'failed-precondition' && /Only packed orders/.test(error.message),
    );
    assert.equal(remoteCalls, 0);
  });
});

test('requires the verified active pickup location before Shiprocket creation', async () => {
  await withAdminEnvironment(async () => {
    const invalidLocations = [
      { ...verifiedPickupLocations[0], postcode: '523001' },
      { ...verifiedPickupLocations[0], active: false },
    ];

    for (const locations of invalidLocations) {
      const { db, orderData } = createBookingDb(createBookingOrder());
      let remoteCalls = 0;

      await assert.rejects(
        createShiprocketOrderForAdmin(db, createBookingRequest(), {
          getPickupLocations: async () => [locations],
          createRemoteOrder: async () => {
            remoteCalls += 1;
            return successfulShiprocketOrder();
          },
        }),
        error => error.code === 'failed-precondition' && /pickup location/.test(error.message),
      );
      assert.equal(remoteCalls, 0);
      assert.equal(orderData.tracking, undefined);
    }
  });
});

test('rejects invalid actual parcel measurements before pickup lookup', async () => {
  await withAdminEnvironment(async () => {
    const { db } = createBookingDb(createBookingOrder());
    let pickupLookups = 0;
    let remoteCalls = 0;

    await assert.rejects(
      createShiprocketOrderForAdmin(
        db,
        createBookingRequest({ lengthCm: 0.5 }),
        {
          getPickupLocations: async () => {
            pickupLookups += 1;
            return verifiedPickupLocations;
          },
          createRemoteOrder: async () => {
            remoteCalls += 1;
            return successfulShiprocketOrder();
          },
        },
      ),
      error => error.code === 'invalid-argument' && /parcel length/.test(error.message),
    );
    assert.equal(pickupLookups, 0);
    assert.equal(remoteCalls, 0);
  });
});

test('builds COD payload from Firestore values and saves Shiprocket IDs', async () => {
  await withAdminEnvironment(async () => {
    const codOrder = createBookingOrder({
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      paymentVerified: false,
    });
    codOrder.customerSnapshot.phone = '+91 9876543210';
    codOrder.shippingAddress.phone = '+91 9876543210';
    const { db, orderData, audits } = createBookingDb(codOrder);
    let remotePayload;

    const result = await createShiprocketOrderForAdmin(
      db,
      createBookingRequest({
        totalPaise: 1,
        customerSnapshot: { name: 'Untrusted Browser Name' },
        weightKg: 1.5,
      }),
      {
        getPickupLocations: async () => verifiedPickupLocations,
        createRemoteOrder: async payload => {
          remotePayload = payload;
          return successfulShiprocketOrder();
        },
      },
    );

    assert.equal(remotePayload.pickup_location, 'virat nagar');
    assert.equal(remotePayload.payment_method, 'COD');
    assert.equal(remotePayload.sub_total, 149);
    assert.equal(remotePayload.order_items[0].selling_price, 149);
    assert.equal(remotePayload.billing_customer_name, 'Maya');
    assert.equal(remotePayload.billing_isd_code, '+91');
    assert.equal(remotePayload.billing_phone, 9876543210);
    assert.equal(remotePayload.shipping_customer_name, 'Maya');
    assert.equal(remotePayload.shipping_pincode, 523001);
    assert.equal(remotePayload.weight, 1.5);
    assert.equal(remotePayload.length, 20);
    assert.equal(result.shiprocketOrderId, '12345');
    assert.equal(result.shipmentId, '67890');
    assert.equal(orderData.status, 'packed');
    assert.equal(orderData.tracking.shiprocket.orderCreationStatus, 'created');
    assert.equal(orderData.tracking.shiprocket.awbCode, undefined);
    assert.equal(audits.length, 2);
  });
});

test('serializes duplicate Shiprocket booking attempts per order', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createBookingOrder());
    let markRemoteStarted;
    let releaseRemote;
    const remoteStarted = new Promise(resolve => {
      markRemoteStarted = resolve;
    });
    const remoteGate = new Promise(resolve => {
      releaseRemote = resolve;
    });
    let remoteCalls = 0;
    const dependencies = {
      getPickupLocations: async () => verifiedPickupLocations,
      createRemoteOrder: async () => {
        remoteCalls += 1;
        markRemoteStarted();
        await remoteGate;
        return successfulShiprocketOrder();
      },
    };

    const firstAttempt = createShiprocketOrderForAdmin(
      db,
      createBookingRequest(),
      dependencies,
    );
    await remoteStarted;

    await assert.rejects(
      createShiprocketOrderForAdmin(db, createBookingRequest(), dependencies),
      error => error.code === 'failed-precondition' && /already exists/.test(error.message),
    );
    releaseRemote();
    await firstAttempt;

    assert.equal(remoteCalls, 1);
    assert.equal(orderData.tracking.shiprocket.orderCreationStatus, 'created');
  });
});

test('requires an explicit retry after confirmed rejection and allows it', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createBookingOrder());
    let remoteCalls = 0;
    const dependencies = {
      getPickupLocations: async () => verifiedPickupLocations,
      createRemoteOrder: async () => {
        remoteCalls += 1;
        if (remoteCalls === 1) {
          const error = new Error('Rejected by Shiprocket');
          error.bookingOutcome = 'not_created';
          throw error;
        }
        return successfulShiprocketOrder();
      },
    };

    await assert.rejects(
      createShiprocketOrderForAdmin(db, createBookingRequest(), dependencies),
      error => error.code === 'failed-precondition' && /rejected/.test(error.message),
    );
    assert.equal(orderData.tracking.shiprocket.orderCreationStatus, 'failed_retryable');
    await assert.rejects(
      createShiprocketOrderForAdmin(db, createBookingRequest(), dependencies),
      error => error.code === 'failed-precondition' && /deliberate retry/.test(error.message),
    );
    assert.equal(remoteCalls, 1);

    await createShiprocketOrderForAdmin(
      db,
      createBookingRequest({ retryFailedBooking: true }),
      dependencies,
    );
    assert.equal(remoteCalls, 2);
    assert.equal(orderData.tracking.shiprocket.orderCreationStatus, 'created');
  });
});

test('blocks retries after an ambiguous Shiprocket creation failure', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createBookingOrder());
    let remoteCalls = 0;
    const dependencies = {
      getPickupLocations: async () => verifiedPickupLocations,
      createRemoteOrder: async () => {
        remoteCalls += 1;
        const error = new Error('Simulated timeout');
        error.bookingOutcome = 'unknown';
        throw error;
      },
    };

    await assert.rejects(
      createShiprocketOrderForAdmin(db, createBookingRequest(), dependencies),
      error => error.code === 'failed-precondition' && /outcome is unknown/.test(error.message),
    );
    assert.equal(orderData.tracking.shiprocket.orderCreationStatus, 'outcome_unknown');
    await assert.rejects(
      createShiprocketOrderForAdmin(
        db,
        createBookingRequest({ retryFailedBooking: true }),
        dependencies,
      ),
      error => error.code === 'failed-precondition' && /awaiting reconciliation/.test(error.message),
    );
    assert.equal(remoteCalls, 1);
  });
});

test('converts only the saved shipment ID and ignores browser order details', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createShiprocketBookedOrder());
    let remoteShipmentId;

    await assignShiprocketAwbForAdmin(
      db,
      createAwbRequest({
        customerSnapshot: { name: 'Untrusted Browser Name' },
        orderDetails: { totalPaise: 1 },
      }),
      {
        assignRemoteAwb: async shipmentId => {
          remoteShipmentId = shipmentId;
          return successfulShiprocketAwb();
        },
      },
    );

    assert.equal(remoteShipmentId, 67890);
    assert.equal(typeof remoteShipmentId, 'number');
    assert.equal(orderData.tracking.shiprocket.shipmentId, '67890');
    assert.equal(orderData.tracking.shiprocket.shiprocketOrderId, '12345');
  });
});

test('rejects browser-supplied shipment IDs', async () => {
  await withAdminEnvironment(async () => {
    const { db } = createBookingDb(createShiprocketBookedOrder());
    let remoteCalls = 0;

    await assert.rejects(
      assignShiprocketAwbForAdmin(
        db,
        createAwbRequest({ shipment_id: 99999 }),
        {
          assignRemoteAwb: async () => {
            remoteCalls += 1;
            return successfulShiprocketAwb();
          },
        },
      ),
      error => error.code === 'invalid-argument',
    );
    assert.equal(remoteCalls, 0);
  });
});

test('rejects invalid saved shipment IDs without calling Shiprocket', async () => {
  await withAdminEnvironment(async () => {
    let remoteCalls = 0;
    for (const shipmentId of [
      '0',
      '-1',
      '1.5',
      ' 67890',
      String(Number.MAX_SAFE_INTEGER + 1),
    ]) {
      const { db } = createBookingDb(
        createShiprocketBookedOrder({ shipmentId }),
      );
      await assert.rejects(
        assignShiprocketAwbForAdmin(db, createAwbRequest(), {
          assignRemoteAwb: async () => {
            remoteCalls += 1;
            return successfulShiprocketAwb();
          },
        }),
        error =>
          error.code === 'failed-precondition' &&
          /shipment ID is invalid/.test(error.message),
      );
    }
    assert.equal(remoteCalls, 0);
  });
});

test('persists a successful AWB response without replacing existing tracking', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData, audits } = createBookingDb(
      createShiprocketBookedOrder(),
    );

    const result = await assignShiprocketAwbForAdmin(
      db,
      createAwbRequest(),
      { assignRemoteAwb: async () => successfulShiprocketAwb() },
    );

    assert.equal(result.awbAssignmentStatus, 'assigned');
    assert.equal(result.awbCode, '321055706540');
    assert.equal(result.shipmentId, '67890');
    assert.equal(result.shiprocketOrderId, '12345');
    assert.equal(orderData.status, 'packed');
    assert.equal(orderData.tracking.existingTrackingField, 'preserve-tracking');
    assert.equal(
      orderData.tracking.shiprocket.existingShiprocketField,
      'preserve-shiprocket',
    );
    assert.equal(
      orderData.tracking.shiprocket.orderCreationStatus,
      'created',
    );
    assert.equal(
      orderData.tracking.shiprocket.awbAssignmentStatus,
      'assigned',
    );
    assert.equal(orderData.tracking.shiprocket.courierName, 'Amazon Surface');
    assert.equal(orderData.tracking.shiprocket.courierCompanyId, 142);
    assert.equal(audits.length, 2);
  });
});

test('blocks retries after a domestic awb_assign_status 0 response', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createShiprocketBookedOrder());
    let remoteCalls = 0;
    const dependencies = {
      assignRemoteAwb: async () => {
        remoteCalls += 1;
        if (remoteCalls === 1) return {
          awb_assign_status: 0,
          response: {
            data: { awb_assign_error: 'Awb Assignment Failed' },
          },
        };
        return successfulShiprocketAwb();
      },
    };

    await assert.rejects(
      assignShiprocketAwbForAdmin(db, createAwbRequest(), dependencies),
      error =>
        error.code === 'failed-precondition' &&
        /outcome is unknown/.test(error.message),
    );
    assert.equal(
      orderData.tracking.shiprocket.awbAssignmentStatus,
      'outcome_unknown',
    );
    await assert.rejects(
      assignShiprocketAwbForAdmin(
        db,
        createAwbRequest({ retryFailedAwbAssignment: true }),
        dependencies,
      ),
      error =>
        error.code === 'failed-precondition' &&
        /already exists or is awaiting reconciliation/.test(error.message),
    );
    assert.equal(remoteCalls, 1);
  });
});

test('marks a success response without an AWB code as outcome unknown', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createShiprocketBookedOrder());

    await assert.rejects(
      assignShiprocketAwbForAdmin(db, createAwbRequest(), {
        assignRemoteAwb: async () => successfulShiprocketAwb({ awb_code: '' }),
      }),
      error =>
        error.code === 'failed-precondition' &&
        /outcome is unknown/.test(error.message),
    );
    assert.equal(
      orderData.tracking.shiprocket.awbAssignmentStatus,
      'outcome_unknown',
    );
  });
});

test('locks concurrent AWB attempts and blocks duplicate assignments', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createShiprocketBookedOrder());
    let markRemoteStarted;
    let releaseRemote;
    const remoteStarted = new Promise(resolve => {
      markRemoteStarted = resolve;
    });
    const remoteGate = new Promise(resolve => {
      releaseRemote = resolve;
    });
    let remoteCalls = 0;
    const dependencies = {
      assignRemoteAwb: async () => {
        remoteCalls += 1;
        markRemoteStarted();
        await remoteGate;
        return successfulShiprocketAwb();
      },
    };

    const firstAttempt = assignShiprocketAwbForAdmin(
      db,
      createAwbRequest(),
      dependencies,
    );
    await remoteStarted;

    await assert.rejects(
      assignShiprocketAwbForAdmin(db, createAwbRequest(), dependencies),
      error =>
        error.code === 'failed-precondition' &&
        /already exists or is awaiting reconciliation/.test(error.message),
    );
    releaseRemote();
    await firstAttempt;

    await assert.rejects(
      assignShiprocketAwbForAdmin(db, createAwbRequest(), dependencies),
      error =>
        error.code === 'failed-precondition' &&
        /already exists or is awaiting reconciliation/.test(error.message),
    );
    assert.equal(remoteCalls, 1);
    assert.equal(
      orderData.tracking.shiprocket.awbAssignmentStatus,
      'assigned',
    );
  });
});

test('blocks every retry after an ambiguous AWB assignment timeout', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(createShiprocketBookedOrder());
    let remoteCalls = 0;

    await assert.rejects(
      assignShiprocketAwbForAdmin(db, createAwbRequest(), {
        assignRemoteAwb: async () => {
          remoteCalls += 1;
          const error = new Error('Simulated timeout');
          error.bookingOutcome = 'unknown';
          throw error;
        },
      }),
      error =>
        error.code === 'failed-precondition' &&
        /outcome is unknown/.test(error.message),
    );
    assert.equal(
      orderData.tracking.shiprocket.awbAssignmentStatus,
      'outcome_unknown',
    );

    await assert.rejects(
      assignShiprocketAwbForAdmin(
        db,
        createAwbRequest({ retryFailedAwbAssignment: true }),
        {
          assignRemoteAwb: async () => {
            remoteCalls += 1;
            return successfulShiprocketAwb();
          },
        },
      ),
      error =>
        error.code === 'failed-precondition' &&
        /already exists or is awaiting reconciliation/.test(error.message),
    );
    assert.equal(remoteCalls, 1);
  });
});

test('requires packed order and created Shiprocket order before AWB assignment', async () => {
  await withAdminEnvironment(async () => {
    const invalidOrders = [
      createShiprocketBookedOrder({}, { status: 'accepted' }),
      createShiprocketBookedOrder(
        { orderCreationStatus: 'in_progress' },
        { status: 'packed' },
      ),
    ];
    let remoteCalls = 0;

    for (const order of invalidOrders) {
      const { db } = createBookingDb(order);
      await assert.rejects(
        assignShiprocketAwbForAdmin(db, createAwbRequest(), {
          assignRemoteAwb: async () => {
            remoteCalls += 1;
            return successfulShiprocketAwb();
          },
        }),
        error => error.code === 'failed-precondition',
      );
    }
    assert.equal(remoteCalls, 0);
  });
});

test('generates a label only from the saved assigned AWB and preserves tracking', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData, audits } = createBookingDb(
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '321055706540',
        courierName: 'Amazon Surface',
      }),
    );
    let remoteShipmentId;

    const result = await generateShiprocketLabelForAdmin(
      db,
      createLabelRequest(),
      {
        generateRemoteLabel: async shipmentId => {
          remoteShipmentId = shipmentId;
          return successfulShiprocketLabel();
        },
      },
    );

    assert.equal(remoteShipmentId, 67890);
    assert.equal(result.shipmentId, '67890');
    assert.equal(result.awbCode, '321055706540');
    assert.equal(result.labelGenerationStatus, 'generated');
    assert.equal(
      result.labelUrl,
      'https://labels.example.test/shipping-label.pdf',
    );
    assert.equal(orderData.status, 'packed');
    assert.equal(orderData.tracking.existingTrackingField, 'preserve-tracking');
    assert.equal(
      orderData.tracking.shiprocket.existingShiprocketField,
      'preserve-shiprocket',
    );
    assert.equal(orderData.tracking.shiprocket.awbCode, '321055706540');
    assert.equal(
      orderData.tracking.shiprocket.labelGenerationStatus,
      'generated',
    );
    assert.equal(
      orderData.tracking.shiprocket.labelUrl,
      'https://labels.example.test/shipping-label.pdf',
    );
    assert.equal(audits.length, 2);
  });
});

test('requires a confirmed assigned AWB and valid saved shipment details for labels', async () => {
  await withAdminEnvironment(async () => {
    const invalidOrders = [
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'in_progress',
        awbCode: '321055706540',
      }),
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        shipmentId: 'invalid',
        awbCode: '321055706540',
      }),
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '',
      }),
    ];
    let remoteCalls = 0;

    for (const order of invalidOrders) {
      const { db } = createBookingDb(order);
      await assert.rejects(
        generateShiprocketLabelForAdmin(db, createLabelRequest(), {
          generateRemoteLabel: async () => {
            remoteCalls += 1;
            return successfulShiprocketLabel();
          },
        }),
        error => error.code === 'failed-precondition',
      );
    }
    assert.equal(remoteCalls, 0);
  });
});

test('rejects browser-supplied label, AWB, or shipment details', async () => {
  await withAdminEnvironment(async () => {
    const { db } = createBookingDb(
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '321055706540',
      }),
    );
    let remoteCalls = 0;

    await assert.rejects(
      generateShiprocketLabelForAdmin(
        db,
        createLabelRequest({ shipment_id: 99999 }),
        {
          generateRemoteLabel: async () => {
            remoteCalls += 1;
            return successfulShiprocketLabel();
          },
        },
      ),
      error => error.code === 'invalid-argument',
    );
    assert.equal(remoteCalls, 0);
  });
});

test('blocks duplicate label generation after completion or an in-progress lock', async () => {
  await withAdminEnvironment(async () => {
    const lockedOrders = [
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '321055706540',
        labelGenerationStatus: 'generated',
        labelUrl: 'https://labels.example.test/shipping-label.pdf',
      }),
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '321055706540',
        labelGenerationStatus: 'in_progress',
        labelGenerationAttemptId: 'existing-attempt',
      }),
    ];
    let remoteCalls = 0;

    for (const order of lockedOrders) {
      const { db } = createBookingDb(order);
      await assert.rejects(
        generateShiprocketLabelForAdmin(db, createLabelRequest(), {
          generateRemoteLabel: async () => {
            remoteCalls += 1;
            return successfulShiprocketLabel();
          },
        }),
        error =>
          error.code === 'failed-precondition' &&
          /already exists or is awaiting reconciliation/.test(error.message),
      );
    }
    assert.equal(remoteCalls, 0);
  });
});

test('serializes concurrent label attempts and blocks duplicate calls', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '321055706540',
      }),
    );
    let markRemoteStarted;
    let releaseRemote;
    const remoteStarted = new Promise(resolve => {
      markRemoteStarted = resolve;
    });
    const remoteGate = new Promise(resolve => {
      releaseRemote = resolve;
    });
    let remoteCalls = 0;
    const dependencies = {
      generateRemoteLabel: async () => {
        remoteCalls += 1;
        markRemoteStarted();
        await remoteGate;
        return successfulShiprocketLabel();
      },
    };

    const firstAttempt = generateShiprocketLabelForAdmin(
      db,
      createLabelRequest(),
      dependencies,
    );
    await remoteStarted;

    await assert.rejects(
      generateShiprocketLabelForAdmin(db, createLabelRequest(), dependencies),
      error =>
        error.code === 'failed-precondition' &&
        /already exists or is awaiting reconciliation/.test(error.message),
    );
    releaseRemote();
    await firstAttempt;

    assert.equal(remoteCalls, 1);
    assert.equal(
      orderData.tracking.shiprocket.labelGenerationStatus,
      'generated',
    );
  });
});

test('marks ambiguous label failures outcome_unknown and blocks retries', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '321055706540',
      }),
    );
    let remoteCalls = 0;

    await assert.rejects(
      generateShiprocketLabelForAdmin(db, createLabelRequest(), {
        generateRemoteLabel: async () => {
          remoteCalls += 1;
          const error = new Error('simulated timeout');
          error.bookingOutcome = 'unknown';
          throw error;
        },
      }),
      error =>
        error.code === 'failed-precondition' &&
        /outcome is unknown/.test(error.message),
    );
    assert.equal(
      orderData.tracking.shiprocket.labelGenerationStatus,
      'outcome_unknown',
    );

    await assert.rejects(
      generateShiprocketLabelForAdmin(
        db,
        createLabelRequest({ retry: true }),
        {
          generateRemoteLabel: async () => {
            remoteCalls += 1;
            return successfulShiprocketLabel();
          },
        },
      ),
      error =>
        error.code === 'failed-precondition' &&
        /already exists or is awaiting reconciliation/.test(error.message),
    );
    assert.equal(remoteCalls, 1);
  });
});

test('does not save a successful label flag without a valid URL', async () => {
  await withAdminEnvironment(async () => {
    const { db, orderData } = createBookingDb(
      createShiprocketBookedOrder({
        awbAssignmentStatus: 'assigned',
        awbCode: '321055706540',
      }),
    );

    await assert.rejects(
      generateShiprocketLabelForAdmin(db, createLabelRequest(), {
        generateRemoteLabel: async () =>
          successfulShiprocketLabel({
            label_url: 'javascript:alert(1)',
          }),
      }),
      error =>
        error.code === 'failed-precondition' &&
        /outcome is unknown/.test(error.message),
    );
    assert.equal(
      orderData.tracking.shiprocket.labelGenerationStatus,
      'outcome_unknown',
    );
    assert.equal(orderData.tracking.shiprocket.labelUrl, undefined);
  });
});
