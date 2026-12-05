'use strict';

const crypto = require('crypto');
const request = require('supertest');
const { newDb, DataType } = require('pg-mem');
const { createDateShifter } = require('../helpers/relativeDates');

const relDate = createDateShifter('2026-11-01');

process.env.NODE_ENV = 'test';
process.env.RAZORPAY_KEY_ID = 'rzp_test_gongo_key';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_gongo_secret_12345';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_webhook_secret_67890';

const { createApp } = require('../../src/app');
const { pool } = require('../../src/config/database');
const { setMockFirebaseAuth } = require('../../src/config/firebase');
const razorpayProvider = require('../../src/services/payment/providers/razorpay.provider');
const cashfreeProvider = require('../../src/services/payment/providers/cashfree.provider');

const usersMigration = require('../../database/migrations/1726300000000_create-users-table');
const partnersShopsMigration = require('../../database/migrations/1726600000000_create-partners-shops-table');
const categoriesCitiesMigration = require('../../database/migrations/1726700000000_create-categories-cities-table');
const vehiclesMigration = require('../../database/migrations/1726800000000_create-vehicles-table');
const vehicleImagesMigration = require('../../database/migrations/1726900000000_create-vehicle-images-table');
const bookingsMigration = require('../../database/migrations/1727000000000_create-bookings-table');
const idempotencyMigration = require('../../database/migrations/1727100000000_create-idempotency-keys-table');
const couponsMigration = require('../../database/migrations/1727200000000_create-coupons-table');
const addCouponColumnsMigration = require('../../database/migrations/1727300000000_add-coupon-columns-to-bookings');
const paymentsMigration = require('../../database/migrations/1727400000000_create-payments-table');

function signRazorpayPayment(orderId, paymentId, secret = process.env.RAZORPAY_KEY_SECRET) {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function signRazorpayWebhook(rawBody, secret = process.env.RAZORPAY_WEBHOOK_SECRET) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

describe('Razorpay Standard Checkout Integration Tests', () => {
  let db;
  let app;
  let mockPool;

  const customer = {
    id: '10000000-0000-4000-8000-000000000011',
    authId: 'auth-rzp-cust-1',
    role: 'customer',
    name: 'Razorpay Customer',
    phone: '9876543210',
    countryCode: '+91',
    email: 'rzp.customer@gongo.in',
  };

  const partnerUser = {
    id: '20000000-0000-4000-8000-000000000022',
    authId: 'auth-rzp-part-1',
    role: 'partner',
    name: 'Razorpay Partner',
    phone: '9876543211',
    countryCode: '+91',
    email: 'rzp.partner@gongo.in',
  };

  const partnerId = '21000000-0000-4000-8000-000000000023';
  const shopId = '22000000-0000-4000-8000-000000000024';
  const vehicleId = '30000000-0000-4000-8000-000000000033';
  let bookingSeq = 0;

  function seedBooking(payableAmount = 1200) {
    bookingSeq += 1;
    const id = `40000000-0000-4000-8000-${String(bookingSeq).padStart(12, '0')}`;
    const startDate = relDate(`2026-11-${10 + bookingSeq}T10:00:00Z`);
    const endDate = relDate(`2026-11-${11 + bookingSeq}T10:00:00Z`);
    db.public.none(`
      INSERT INTO bookings (
        id, customer_id, vehicle_id, status, rental_type,
        start_at, end_at, base_amount, security_deposit, total_amount
      ) VALUES (
        '${id}', '${customer.id}', '${vehicleId}', 'PENDING', 'DAILY',
        '${startDate}', '${endDate}', ${payableAmount}, 0, ${payableAmount}
      );
    `);
    return id;
  }

  beforeAll(async () => {
    db = newDb();
    db.registerExtension('pgcrypto', (schema) => {
      schema.registerFunction({
        name: 'gen_random_uuid',
        returns: DataType.uuid,
        impure: true,
        implementation: () => crypto.randomUUID(),
      });
    });

    const pgm = {
      sql: (statement) => {
        if (
          !statement.includes('LANGUAGE plpgsql')
          && !statement.includes('TRIGGER')
          && !statement.includes('btree_gist')
          && !statement.includes('EXCLUDE')
          && !statement.includes('DO $$')
        ) {
          db.public.none(statement);
        }
      },
    };

    await usersMigration.up(pgm);
    await partnersShopsMigration.up(pgm);
    await categoriesCitiesMigration.up(pgm);
    await vehiclesMigration.up(pgm);
    await vehicleImagesMigration.up(pgm);
    await bookingsMigration.up(pgm);
    await idempotencyMigration.up(pgm);
    await couponsMigration.up(pgm);
    await addCouponColumnsMigration.up(pgm);
    await paymentsMigration.up(pgm);

    const adapter = db.adapters.createPg();
    mockPool = new adapter.Pool();
    pool.query = mockPool.query.bind(mockPool);
    pool.connect = mockPool.connect.bind(mockPool);

    setMockFirebaseAuth({
      verifyIdToken: jest.fn().mockImplementation(async (token) => {
        if (token === 'token-rzp-cust') {
          return { uid: customer.authId, auth_time: Math.floor(Date.now() / 1000), role: 'customer' };
        }
        throw new Error('Invalid token');
      }),
    });

    db.public.none(`
      INSERT INTO users (id, role, name, country_code, phone, email, auth_provider, auth_id, is_active)
      VALUES
        ('${customer.id}', '${customer.role}', '${customer.name}', '${customer.countryCode}', '${customer.phone}', '${customer.email}', 'firebase', '${customer.authId}', true),
        ('${partnerUser.id}', '${partnerUser.role}', '${partnerUser.name}', '${partnerUser.countryCode}', '${partnerUser.phone}', '${partnerUser.email}', 'firebase', '${partnerUser.authId}', true);

      INSERT INTO partners (id, user_id, business_name, verification_status, is_active)
      VALUES ('${partnerId}', '${partnerUser.id}', 'RZP Rentals', 'approved', true);

      INSERT INTO shops (id, partner_id, shop_name, is_active)
      VALUES ('${shopId}', '${partnerId}', 'RZP Hub', true);
    `);

    const cat = db.public.one("SELECT id FROM vehicle_categories WHERE slug = 'bike'");
    db.public.none(`
      INSERT INTO vehicles (
        id, shop_id, category_id, brand, model, vehicle_name,
        year, fuel_type, transmission, seats, price_per_hour, price_per_day,
        price_per_week, price_per_month, security_deposit, late_fee_per_hour,
        extra_km_charge, listing_status, pickup_address
      ) VALUES (
        '${vehicleId}', '${shopId}', '${cat.id}', 'Honda', 'Activa',
        'Honda Activa RZP', 2024, 'PETROL', 'AUTOMATIC', 2,
        80.00, 700.00, 4200.00, 15000.00, 0.00, 100.00, 10.00, 'ACTIVE', 'Test Hub'
      );
    `);

    razorpayProvider.keyId = process.env.RAZORPAY_KEY_ID;
    razorpayProvider.keySecret = process.env.RAZORPAY_KEY_SECRET;
    razorpayProvider.webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    app = createApp();
  });

  beforeEach(() => {
    let orderCounter = 0;
    razorpayProvider.setMockDelegate({
      createOrder: async ({ orderId, amountInPaise, orderCurrency }) => {
        orderCounter += 1;
        return {
          providerOrderId: `order_rzp_${Date.now()}_${orderCounter}`,
          receipt: orderId,
          amountInPaise,
          orderCurrency,
          orderStatus: 'ACTIVE',
          paymentSessionId: null,
          keyId: razorpayProvider.keyId,
        };
      },
      getOrderStatus: async (providerOrderId) => ({
        providerOrderId,
        orderStatus: 'ACTIVE',
      }),
    });

    cashfreeProvider.setMockDelegate({
      createOrder: async ({ orderId }) => ({
        providerOrderId: orderId,
        paymentSessionId: `session_cf_${orderId}`,
        orderStatus: 'ACTIVE',
        cfOrderId: `cf_${orderId}`,
      }),
      getOrderStatus: async (orderId) => ({
        providerOrderId: orderId,
        orderStatus: 'ACTIVE',
      }),
    });
  });

  afterAll(() => {
    razorpayProvider.setMockDelegate(null);
    cashfreeProvider.setMockDelegate(null);
  });

  it('1. Rejects missing request fields on create-order and verify', async () => {
    const createRes = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({});
    expect(createRes.status).toBe(400);

    const verifyRes = await request(app)
      .post('/api/v1/payments/razorpay/verify')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ razorpay_order_id: 'order_only' });
    expect(verifyRes.status).toBe(400);
    expect(verifyRes.body.code).toBe('PAYMENT_VERIFICATION_FAILED');
  });

  it('2. Rejects client-supplied amount injection and enforces minimum 100 paise', async () => {
    const bookingId = seedBooking(0.5); // 50 paise (< 100 paise)

    const injectedRes = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId, amount: 9999 });
    expect(injectedRes.status).toBe(400);

    const lowAmountRes = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId });
    expect(lowAmountRes.status).toBe(400);
    expect(lowAmountRes.body.code).toBe('PAYMENT_AMOUNT_TOO_LOW');
  });

  it('3. Creates Razorpay order, rejects invalid signature, verifies valid signature, and is idempotent on duplicate verify', async () => {
    const bookingId = seedBooking(1200);

    const createRes = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .set('Idempotency-Key', `idem-rzp-${bookingId}`)
      .send({ bookingId });

    expect(createRes.status).toBe(201);
    const { orderId, amountInPaise, keyId } = createRes.body.data;
    expect(orderId).toMatch(/^order_rzp_/);
    expect(amountInPaise).toBe(120000);
    expect(keyId).toBe(process.env.RAZORPAY_KEY_ID);
    expect(JSON.stringify(createRes.body)).not.toContain(process.env.RAZORPAY_KEY_SECRET);

    const badVerify = await request(app)
      .post('/api/v1/payments/razorpay/verify')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({
        bookingId,
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_test_001',
        razorpay_signature: 'invalid_forged_signature',
      });
    expect(badVerify.status).toBe(400);
    expect(badVerify.body.code).toBe('PAYMENT_VERIFICATION_FAILED');

    const bookingBefore = db.public.one(`SELECT status FROM bookings WHERE id = '${bookingId}';`);
    expect(bookingBefore.status).toBe('PAYMENT_PENDING');

    const validSig = signRazorpayPayment(orderId, 'pay_test_001');
    const goodVerify = await request(app)
      .post('/api/v1/payments/razorpay/verify')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({
        bookingId,
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_test_001',
        razorpay_signature: validSig,
      });
    expect(goodVerify.status).toBe(200);
    expect(goodVerify.body.data.verified).toBe(true);
    expect(goodVerify.body.data.alreadyProcessed).toBe(false);

    const bookingAfter = db.public.one(`SELECT status FROM bookings WHERE id = '${bookingId}';`);
    expect(['CONFIRMED', 'payment_completed']).toContain(bookingAfter.status);

    const dupVerify = await request(app)
      .post('/api/v1/payments/razorpay/verify')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({
        bookingId,
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_test_001',
        razorpay_signature: validSig,
      });
    expect(dupVerify.status).toBe(200);
    expect(dupVerify.body.data.verified).toBe(true);
    expect(dupVerify.body.data.alreadyProcessed).toBe(true);
  });

  it('4. Verifies Razorpay webhooks idempotently and handles payment.failed', async () => {
    const bookingId = seedBooking(1500);
    const createRes = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId });
    const { orderId } = createRes.body.data;

    const payloadObj = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_wh_001',
            order_id: orderId,
            amount: 150000,
            currency: 'INR',
            method: 'upi',
            status: 'captured',
          },
        },
      },
    };
    const rawBody = JSON.stringify(payloadObj);

    const badWh = await request(app)
      .post('/api/v1/payments/webhook/razorpay')
      .set('x-razorpay-signature', 'bad_sig')
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(badWh.status).toBe(400);

    const whSig = signRazorpayWebhook(rawBody);
    const goodWh = await request(app)
      .post('/api/v1/payments/webhook/razorpay')
      .set('x-razorpay-signature', whSig)
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(goodWh.status).toBe(200);

    const dupWh = await request(app)
      .post('/api/v1/payments/webhook/razorpay')
      .set('x-razorpay-signature', whSig)
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(dupWh.status).toBe(200);
    expect(dupWh.body.data.alreadyProcessed).toBe(true);

    const failBookingId = seedBooking(900);
    const failCreate = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId: failBookingId });
    const failOrderId = failCreate.body.data.orderId;

    const failBody = JSON.stringify({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: 'pay_fail_001',
            order_id: failOrderId,
            amount: 90000,
            currency: 'INR',
            error_description: 'Payment declined by bank',
          },
        },
      },
    });
    const failWh = await request(app)
      .post('/api/v1/payments/webhook/razorpay')
      .set('x-razorpay-signature', signRazorpayWebhook(failBody))
      .set('Content-Type', 'application/json')
      .send(failBody);
    expect(failWh.status).toBe(200);

    const payRow = db.public.one(`SELECT status FROM payments WHERE provider_order_id = '${failOrderId}';`);
    expect(payRow.status).toBe('failed');
  });

  it('5. Reconciles delayed Razorpay payment confirmation via getPaymentStatus', async () => {
    const bookingId = seedBooking(800);
    const createRes = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId });
    const { orderId } = createRes.body.data;

    razorpayProvider.setMockDelegate({
      getOrderStatus: async () => ({
        providerOrderId: orderId,
        providerPaymentId: 'pay_delayed_001',
        orderStatus: 'PAID',
        paymentAmount: 800,
        paymentCurrency: 'INR',
        paymentMethod: 'upi',
      }),
    });

    const statusRes = await request(app)
      .get(`/api/v1/bookings/${bookingId}/payment`)
      .set('Authorization', 'Bearer token-rzp-cust');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.payment.status).toBe('paid');

    const bookingRow = db.public.one(`SELECT status FROM bookings WHERE id = '${bookingId}';`);
    expect(['CONFIRMED', 'payment_completed']).toContain(bookingRow.status);
  });

  it('6. Renders Razorpay checkout page with dismissal handling and preserves Cashfree gateway', async () => {
    const rzpBookingId = seedBooking(1000);
    const rzpRes = await request(app)
      .post('/api/v1/payments/razorpay/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId: rzpBookingId });
    const { orderId } = rzpRes.body.data;

    const checkoutPage = await request(app)
      .get(`/api/v1/payments/razorpay/checkout/${orderId}`);
    expect(checkoutPage.status).toBe(200);
    expect(checkoutPage.text).toContain('checkout.razorpay.com/v1/checkout.js');
    expect(checkoutPage.text).toContain('status=DISMISSED');

    const cfBookingId = seedBooking(1000);
    const cfRes = await request(app)
      .post(`/api/v1/bookings/${cfBookingId}/payment`)
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({});
    expect(cfRes.status).toBe(201);
    expect(cfRes.body.data.payment.provider).toBe('CASHFREE');
    expect(cfRes.body.data.payment.paymentSessionId).toMatch(/^session_cf_/);
  });

  it('7. Unified POST /api/v1/payments/create-order dispatches cashfree & razorpay, rejects invalid gateways, and enforces idempotency', async () => {
    const cfBookingId = seedBooking(1100);
    const rzpBookingId = seedBooking(1300);

    // Invalid / missing gateway rejected with 400 (never silently falls back to Cashfree)
    const missingGw = await request(app)
      .post('/api/v1/payments/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId: cfBookingId });
    expect(missingGw.status).toBe(400);
    expect(missingGw.body.code).toBe('UNSUPPORTED_PAYMENT_GATEWAY');

    const badGw = await request(app)
      .post('/api/v1/payments/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .send({ bookingId: cfBookingId, gateway: 'stripe' });
    expect(badGw.status).toBe(400);
    expect(badGw.body.code).toBe('UNSUPPORTED_PAYMENT_GATEWAY');

    // Cashfree via unified endpoint (and /customer/payments alias)
    const cfOrderRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .set('Idempotency-Key', `unified-cf-${cfBookingId}`)
      .send({ bookingId: cfBookingId, gateway: 'cashfree' });
    expect(cfOrderRes.status).toBe(201);
    expect(cfOrderRes.body.data.gateway).toBe('cashfree');
    expect(cfOrderRes.body.data.paymentSessionId).toMatch(/^session_cf_/);
    expect(cfOrderRes.body.data.payment.provider).toBe('CASHFREE');

    // Razorpay via unified endpoint (and /customer/payments alias)
    const rzpOrderRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .set('Idempotency-Key', `unified-rzp-${rzpBookingId}`)
      .send({ bookingId: rzpBookingId, gateway: 'razorpay' });
    expect(rzpOrderRes.status).toBe(201);
    expect(rzpOrderRes.body.data.gateway).toBe('razorpay');
    expect(rzpOrderRes.body.data.orderId).toMatch(/^order_rzp_/);
    expect(rzpOrderRes.body.data.amountInPaise).toBe(130000);
    expect(rzpOrderRes.body.data.payment.provider).toBe('RAZORPAY');

    // Idempotent replay returns same order with status 200
    const rzpReplay = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-rzp-cust')
      .set('Idempotency-Key', `unified-rzp-${rzpBookingId}`)
      .send({ bookingId: rzpBookingId, gateway: 'razorpay' });
    expect(rzpReplay.status).toBe(200);
    expect(rzpReplay.body.data.orderId).toBe(rzpOrderRes.body.data.orderId);
  });
});
