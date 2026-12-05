'use strict';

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
const BookingRepository = require('../../src/repositories/booking.repository');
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

describe('Payment Fixes Regression Tests (Phases 1, 2, 6, 7)', () => {
  let db;
  let app;
  let mockPool;
  let bookingSeq = 0;

  const customer = {
    id: '10000000-0000-4000-8000-000000000091',
    authId: 'auth-reg-cust-1',
    role: 'customer',
    name: 'Regression Customer',
    phone: '9876543299',
    countryCode: '+91',
    email: 'reg.customer@gongo.in',
  };

  const partnerUser = {
    id: '20000000-0000-4000-8000-000000000092',
    authId: 'auth-reg-part-1',
    role: 'partner',
    name: 'Regression Partner',
    phone: '9876543298',
    countryCode: '+91',
    email: 'reg.partner@gongo.in',
  };

  const partnerId = '21000000-0000-4000-8000-000000000093';
  const shopId = '22000000-0000-4000-8000-000000000094';
  const vehicleId = '30000000-0000-4000-8000-000000000095';

  function seedBookingRow({ subtotal = 1, platformFee = 4.24, taxAmount = 0.76, securityDeposit = 1 }) {
    bookingSeq += 1;
    const id = `40000000-0000-4000-8000-${String(900 + bookingSeq).padStart(12, '0')}`;
    const startDate = relDate(`2026-11-${10 + bookingSeq}T10:00:00Z`);
    const endDate = relDate(`2026-11-${11 + bookingSeq}T10:00:00Z`);
    const totalAmount = subtotal + securityDeposit; // Mimics BookingService.createBooking

    db.public.none(`
      INSERT INTO bookings (
        id, customer_id, vehicle_id, status, rental_type, start_at, end_at,
        base_amount, discount_amount, security_deposit, total_amount
      ) VALUES (
        '${id}', '${customer.id}', '${vehicleId}', 'PENDING', 'DAILY',
        '${startDate}', '${endDate}', ${subtotal}, 0, ${securityDeposit}, ${totalAmount}
      );
    `);

    return { id, subtotal, platformFee, taxAmount, securityDeposit, totalAmount };
  }

  beforeAll(async () => {
    const crypto = require('crypto');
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

    const pgAdapter = db.adapters.createPg();
    mockPool = new pgAdapter.Pool();

    await mockPool.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_status VARCHAR(50);
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'PENDING';
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS platform_fee NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS subtotal NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS extra_charges NUMERIC(12,2) DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_initiated_at TIMESTAMPTZ;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_expires_at TIMESTAMPTZ;
    `);

    await mockPool.query(`
      INSERT INTO users (id, role, name, country_code, phone, email, auth_provider, auth_id, is_active) VALUES
      ('${customer.id}', 'customer', '${customer.name}', '+91', '${customer.phone}', '${customer.email}', 'firebase', '${customer.authId}', true),
      ('${partnerUser.id}', 'partner', '${partnerUser.name}', '+91', '${partnerUser.phone}', '${partnerUser.email}', 'firebase', '${partnerUser.authId}', true);

      INSERT INTO partners (id, user_id, business_name, verification_status, is_active) VALUES
      ('${partnerId}', '${partnerUser.id}', 'Reg Rentals', 'approved', true);

      INSERT INTO shops (id, partner_id, shop_name, is_active) VALUES
      ('${shopId}', '${partnerId}', 'Reg Shop', true);
    `);

    const cat = db.public.one("SELECT id FROM vehicle_categories WHERE slug = 'bike'");
    await mockPool.query(`
      INSERT INTO vehicles (
        id, shop_id, category_id, brand, model, vehicle_name,
        year, fuel_type, transmission, seats, price_per_hour, price_per_day,
        price_per_week, price_per_month, security_deposit, late_fee_per_hour,
        extra_km_charge, listing_status, pickup_address
      ) VALUES (
        '${vehicleId}', '${shopId}', '${cat.id}', 'KTM', 'Duke 390',
        'KTM Duke 390', 2026, 'PETROL', 'MANUAL', 2,
        1.00, 1.00, 7.00, 30.00, 1.00, 50.00, 1.00, 'ACTIVE', 'Reg Hub'
      );
    `);

    razorpayProvider.keyId = process.env.RAZORPAY_KEY_ID;
    razorpayProvider.keySecret = process.env.RAZORPAY_KEY_SECRET;
    razorpayProvider.webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    jest.spyOn(pool, 'query').mockImplementation((text, params) => mockPool.query(text, params));
    jest.spyOn(pool, 'connect').mockImplementation(() => mockPool.connect());

    setMockFirebaseAuth({
      verifyIdToken: async (token) => {
        if (token === 'token-reg-customer') {
          return { uid: customer.authId, auth_time: Math.floor(Date.now() / 1000), role: 'customer', email: customer.email };
        }
        throw new Error('Invalid token');
      },
    });

    app = createApp();
  });

  afterAll(async () => {
    razorpayProvider.setMockDelegate(null);
    cashfreeProvider.setMockDelegate(null);
    jest.restoreAllMocks();
  });

  it('Phase 1: mapBookingDto preserves platform_fee + tax_amount in payableAmount when payable_amount column is absent', () => {
    const mapped = BookingRepository.mapBookingDto({
      id: 'b-1',
      customer_id: customer.id,
      vehicle_id: vehicleId,
      status: 'PENDING',
      start_at: '2026-11-10T10:00:00Z',
      end_at: '2026-11-11T10:00:00Z',
      base_amount: 1,
      subtotal: 1,
      discount_amount: 0,
      platform_fee: 4.24,
      tax_amount: 0.76,
      security_deposit: 1,
      total_amount: 2,
    });

    expect(mapped.payableAmount).toBe(6);
    expect(mapped.pricingSnapshot.payableAmount).toBe(6);
    expect(mapped.totalAmount).toBe(2);
    expect(mapped.pricingSnapshot.securityDeposit).toBe(1);
  });

  it('Phase 1 & 7: /api/v1/customer/payments/create-order is mounted, rejects unauth 401, and creates ₹6 (600 paise) order', async () => {
    const unauthRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .send({});
    expect(unauthRes.status).toBe(401);

    const { id: bookingId } = seedBookingRow({ subtotal: 1, platformFee: 4.24, taxAmount: 0.76, securityDeposit: 1 });
    await mockPool.query('UPDATE bookings SET platform_fee = 4.24, tax_amount = 0.76, subtotal = 1 WHERE id = $1', [bookingId]);

    let capturedOrderPayload = null;
    razorpayProvider.setMockDelegate({
      createOrder: async (payload) => {
        capturedOrderPayload = payload;
        return {
          providerOrderId: 'order_rzp_reg_600',
          receipt: payload.orderId,
          amountInPaise: payload.amountInPaise,
          orderCurrency: 'INR',
          orderStatus: 'ACTIVE',
          paymentSessionId: null,
          keyId: process.env.RAZORPAY_KEY_ID,
        };
      },
      getOrderStatus: async () => ({
        providerOrderId: 'order_rzp_reg_600',
        orderStatus: 'ACTIVE',
      }),
    });

    const bookingRes = await request(app)
      .get(`/api/v1/customer/bookings/${bookingId}`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(bookingRes.status).toBe(200);
    expect(bookingRes.body.data.booking.payableAmount).toBe(6);

    const rejectedAmountRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'razorpay', amount: 1 });
    expect(rejectedAmountRes.status).toBe(400);

    const orderRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'razorpay' });
    expect(orderRes.status).toBe(201);
    expect(orderRes.body.data.amount).toBe(6);
    expect(orderRes.body.data.amountInPaise).toBe(600);
    expect(capturedOrderPayload.orderAmount).toBe(6);
    expect(capturedOrderPayload.amountInPaise).toBe(600);
  });

  it('Phase 2: getPaymentStatus reconciles Razorpay paymentAmount & providerPaymentId', async () => {
    const { id: bookingId } = seedBookingRow({ subtotal: 1, platformFee: 4.24, taxAmount: 0.76, securityDeposit: 1 });
    await mockPool.query('UPDATE bookings SET platform_fee = 4.24, tax_amount = 0.76, subtotal = 1 WHERE id = $1', [bookingId]);

    razorpayProvider.setMockDelegate({
      createOrder: async (payload) => ({
        providerOrderId: 'order_rzp_reconcile_1',
        receipt: payload.orderId,
        amountInPaise: payload.amountInPaise,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentSessionId: null,
        keyId: process.env.RAZORPAY_KEY_ID,
      }),
      getOrderStatus: async () => ({
        providerOrderId: 'order_rzp_reconcile_1',
        providerPaymentId: 'pay_rzp_captured_99',
        orderStatus: 'PAID',
        paymentAmount: 6,
        paymentCurrency: 'INR',
        paymentMethod: 'UPI',
      }),
    });

    await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'razorpay' });

    const statusRes = await request(app)
      .get(`/api/v1/customer/bookings/${bookingId}/payment`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.payment.status).toBe('paid');
    expect(statusRes.body.data.payment.isPaid).toBe(true);
    expect(statusRes.body.data.payment.amount).toBe(6);
  });

  it('Phase 6: blocks cross-gateway retry when provider status is unknown or authorized-pending', async () => {
    const { id: bookingId } = seedBookingRow({ subtotal: 100, platformFee: 0, taxAmount: 0, securityDeposit: 0 });
    await mockPool.query('UPDATE bookings SET subtotal = 100 WHERE id = $1', [bookingId]);

    razorpayProvider.setMockDelegate({
      createOrder: async (payload) => ({
        providerOrderId: 'order_rzp_dup_1',
        receipt: payload.orderId,
        amountInPaise: payload.amountInPaise,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentSessionId: null,
        keyId: process.env.RAZORPAY_KEY_ID,
      }),
      getOrderStatus: async () => {
        throw new Error('Network timeout reaching Razorpay');
      },
    });

    const firstRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'razorpay' });
    expect(firstRes.status).toBe(201);

    const switchDuringError = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'cashfree' });
    expect(switchDuringError.status).toBe(409);

    razorpayProvider.setMockDelegate({
      getOrderStatus: async () => ({
        providerOrderId: 'order_rzp_dup_1',
        providerPaymentId: 'pay_rzp_auth_1',
        orderStatus: 'PENDING',
      }),
    });

    const retryWhileAuthorized = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'razorpay' });
    expect(retryWhileAuthorized.status).toBe(409);

    razorpayProvider.setMockDelegate({
      getOrderStatus: async () => ({
        providerOrderId: 'order_rzp_dup_1',
        orderStatus: 'FAILED',
      }),
    });
    cashfreeProvider.setMockDelegate({
      createOrder: async (payload) => ({
        providerOrderId: payload.orderId,
        paymentSessionId: 'session_cf_after_fail',
        orderStatus: 'ACTIVE',
      }),
    });

    const switchAfterFailure = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'cashfree' });
    expect(switchAfterFailure.status).toBe(201);
  });
});
