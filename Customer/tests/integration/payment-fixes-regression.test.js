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
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

      CREATE TABLE refunds (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        refund_reference VARCHAR(100),
        booking_id UUID NOT NULL,
        customer_id UUID NOT NULL,
        payment_id UUID,
        cancellation_id UUID,
        refund_number VARCHAR(100),
        requested_amount NUMERIC(12,2) DEFAULT 0,
        approved_amount NUMERIC(12,2) DEFAULT 0,
        refunded_amount NUMERIC(12,2) DEFAULT 0,
        currency VARCHAR(10) DEFAULT 'INR',
        reason TEXT,
        status VARCHAR(50) DEFAULT 'pending',
        requested_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        upi_id VARCHAR(255),
        original_paid_amount NUMERIC(10,2) DEFAULT 0,
        refund_percentage NUMERIC(5,2) DEFAULT 0,
        policy_name VARCHAR(100),
        metadata JSONB,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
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

  it('Payment Retry Availability: excludes own active PAYMENT_PENDING booking for Cashfree & Razorpay, blocks others and expired bookings', async () => {
    const startAt = relDate('2026-11-22T10:00:00Z');
    const endAt = relDate('2026-11-23T10:00:00Z');
    const futureExpiry = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const pendingBookingId = '40000000-0000-4000-8000-000000000951';

    await mockPool.query(`
      INSERT INTO bookings (
        id, customer_id, vehicle_id, status, rental_type, start_at, end_at,
        base_amount, discount_amount, security_deposit, total_amount, platform_fee, tax_amount, subtotal, payment_expires_at
      ) VALUES (
        '${pendingBookingId}', '${customer.id}', '${vehicleId}', 'PAYMENT_PENDING', 'DAILY',
        '${startAt}', '${endAt}', 1, 0, 1, 2, 4.24, 0.76, 1, '${futureExpiry}'
      );
    `);

    // Without excludeBookingId, the pending booking blocks the slot
    const withoutExclude = await request(app)
      .get('/api/v1/customer/bookings/availability')
      .set('Authorization', 'Bearer token-reg-customer')
      .query({ vehicleId, startAt, endAt });
    expect(withoutExclude.status).toBe(200);
    expect(withoutExclude.body.data.isAvailable).toBe(false);

    // With own excludeBookingId, the slot is available for retrying payment
    const withExclude = await request(app)
      .get('/api/v1/customer/bookings/availability')
      .set('Authorization', 'Bearer token-reg-customer')
      .query({ vehicleId, startAt, endAt, excludeBookingId: pendingBookingId });
    expect(withExclude.status).toBe(200);
    expect(withExclude.body.data.isAvailable).toBe(true);

    // Retry with Cashfree succeeds using the existing booking
    cashfreeProvider.setMockDelegate({
      createOrder: async (payload) => ({
        providerOrderId: payload.orderId,
        paymentSessionId: 'session_cf_retry_ok',
        orderStatus: 'ACTIVE',
      }),
      getOrderStatus: async () => ({
        providerOrderId: 'cf_retry',
        orderStatus: 'FAILED',
      }),
    });
    const cfRetryRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId: pendingBookingId, gateway: 'cashfree' });
    expect(cfRetryRes.status).toBe(201);
    expect(cfRetryRes.body.data.amount).toBe(6);

    // Retry with Razorpay (after previous Cashfree order failed) succeeds using the same booking
    razorpayProvider.setMockDelegate({
      createOrder: async (payload) => ({
        providerOrderId: 'order_rzp_retry_ok',
        receipt: payload.orderId,
        amountInPaise: payload.amountInPaise,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentSessionId: null,
        keyId: process.env.RAZORPAY_KEY_ID,
      }),
    });
    const rzpRetryRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId: pendingBookingId, gateway: 'razorpay' });
    expect(rzpRetryRes.status).toBe(201);
    expect(rzpRetryRes.body.data.amountInPaise).toBe(600);

    // Verify no duplicate booking was created
    const countRes = await mockPool.query('SELECT COUNT(*)::int AS cnt FROM bookings WHERE id = $1', [pendingBookingId]);
    expect(countRes.rows[0].cnt).toBe(1);

    // Expired reservation cannot bypass availability check
    const pastExpiry = new Date(Date.now() - 60 * 1000).toISOString();
    await mockPool.query('UPDATE bookings SET payment_expires_at = $1 WHERE id = $2', [pastExpiry, pendingBookingId]);
    const expiredCheck = await request(app)
      .get('/api/v1/customer/bookings/availability')
      .set('Authorization', 'Bearer token-reg-customer')
      .query({ vehicleId, startAt, endAt, excludeBookingId: pendingBookingId });
    expect(expiredCheck.status).toBe(200);
    expect(expiredCheck.body.data.isAvailable).toBe(false);

    // Overlapping booking by another customer still blocks even when excluding own booking
    const otherBookingId = '40000000-0000-4000-8000-000000000952';
    await mockPool.query('UPDATE bookings SET payment_expires_at = $1 WHERE id = $2', [futureExpiry, pendingBookingId]);
    await mockPool.query(`
      INSERT INTO bookings (
        id, customer_id, vehicle_id, status, rental_type, start_at, end_at,
        base_amount, discount_amount, security_deposit, total_amount, subtotal
      ) VALUES (
        '${otherBookingId}', '${partnerUser.id}', '${vehicleId}', 'PAYMENT_COMPLETED', 'DAILY',
        '${startAt}', '${endAt}', 1, 0, 1, 2, 1
      );
    `);
    const blockedByOther = await request(app)
      .get('/api/v1/customer/bookings/availability')
      .set('Authorization', 'Bearer token-reg-customer')
      .query({ vehicleId, startAt, endAt, excludeBookingId: pendingBookingId });
    expect(blockedByOther.status).toBe(200);
    expect(blockedByOther.body.data.isAvailable).toBe(false);
  });

  it('Partner Phone Mapping & Privacy Gating: masks before confirmation, reveals real partner phone after confirmation, and isolates multiple partners', async () => {
    const startAt = relDate('2026-11-25T10:00:00Z');
    const endAt = relDate('2026-11-26T10:00:00Z');
    const pendingBookingId = '40000000-0000-4000-8000-000000000960';
    const confirmedBookingId = '40000000-0000-4000-8000-000000000961';
    const cancelledBookingId = '40000000-0000-4000-8000-000000000962';

    // Set partnerUser phone to 10-digit Miniride-style number for verification
    await mockPool.query('UPDATE users SET phone = $1 WHERE id = $2', ['7898114898', partnerUser.id]);

    await mockPool.query(`
      INSERT INTO bookings (
        id, customer_id, vehicle_id, status, rental_type, start_at, end_at,
        base_amount, discount_amount, security_deposit, total_amount, subtotal
      ) VALUES
      ('${pendingBookingId}', '${customer.id}', '${vehicleId}', 'PAYMENT_PENDING', 'DAILY', '${startAt}', '${endAt}', 100, 0, 0, 100, 100),
      ('${confirmedBookingId}', '${customer.id}', '${vehicleId}', 'PAYMENT_COMPLETED', 'DAILY', '${relDate('2026-11-27T10:00:00Z')}', '${relDate('2026-11-28T10:00:00Z')}', 100, 0, 0, 100, 100),
      ('${cancelledBookingId}', '${customer.id}', '${vehicleId}', 'CANCELLED', 'DAILY', '${relDate('2026-11-29T10:00:00Z')}', '${relDate('2026-11-30T10:00:00Z')}', 100, 0, 0, 100, 100);
    `);

    // 1. Before confirmation (PAYMENT_PENDING): full number is NOT exposed; masked number IS returned
    const pendingRes = await request(app)
      .get(`/api/v1/customer/bookings/${pendingBookingId}`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.data.booking.partnerPhone).toBeNull();
    expect(pendingRes.body.data.booking.vehicle.partner.phone).toBeNull();
    expect(pendingRes.body.data.booking.isPartnerPhoneRevealed).toBe(false);
    expect(pendingRes.body.data.booking.partnerPhoneMasked).toBe('+91 XXXXX X898');

    // 2. Cancelled/Failed booking: full number is NOT exposed
    const cancelledRes = await request(app)
      .get(`/api/v1/customer/bookings/${cancelledBookingId}`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(cancelledRes.status).toBe(200);
    expect(cancelledRes.body.data.booking.partnerPhone).toBeNull();
    expect(cancelledRes.body.data.booking.isPartnerPhoneRevealed).toBe(false);

    // 3. After confirmation (PAYMENT_COMPLETED): full formatted number IS revealed, never mock 98260 12345
    const detailRes = await request(app)
      .get(`/api/v1/customer/bookings/${confirmedBookingId}`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.booking.partnerPhone).toBe('+91 7898114898');
    expect(detailRes.body.data.booking.vehicle.partner.phone).toBe('+91 7898114898');
    expect(detailRes.body.data.booking.isPartnerPhoneRevealed).toBe(true);
    expect(detailRes.body.data.booking.partnerPhone).not.toBe('+91 98260 12345');

    // 4. Multiple partners: another partner's confirmed booking resolves to that partner's own phone
    const otherDto = BookingRepository.mapBookingDto({
      id: 'b-other-partner',
      customer_id: customer.id,
      vehicle_id: vehicleId,
      vehicle_name: 'Honda Activa',
      status: 'CONFIRMED',
      payment_status: 'PAID',
      start_at: startAt,
      end_at: endAt,
      subtotal: 100,
      total_amount: 100,
      partner_phone: '9123456780',
    });
    expect(otherDto.partnerPhone).toBe('+91 9123456780');

    // 5. Missing partner phone returns null rather than a fake fallback
    const emptyMapped = BookingRepository.mapBookingDto({
      id: 'b-no-phone',
      customer_id: customer.id,
      vehicle_id: vehicleId,
      vehicle_name: 'KTM Duke 390',
      status: 'CONFIRMED',
      payment_status: 'PAID',
      start_at: startAt,
      end_at: endAt,
      subtotal: 100,
      total_amount: 100,
      partner_phone: null,
    });
    expect(emptyMapped.partnerPhone).toBeNull();
    expect(emptyMapped.partnerPhoneMasked).toBeNull();
    expect(emptyMapped.vehicle.partner.phone).toBeNull();

    // 6. Authorization enforced: unauthenticated request rejected with 401
    const unauthDetail = await request(app)
      .get(`/api/v1/customer/bookings/${confirmedBookingId}`);
    expect(unauthDetail.status).toBe(401);
  });

  it('Razorpay Supabase-Schema Verification: resolves provider from payment_attempts when payments.provider is null, rejects non-Razorpay orders, and stays idempotent', async () => {
    const crypto = require('crypto');
    const PaymentRepository = require('../../src/repositories/payment.repository');

    const { id: bookingId } = seedBookingRow({ subtotal: 2, platformFee: 0, taxAmount: 0, securityDeposit: 0 });
    await mockPool.query('UPDATE bookings SET subtotal = 2 WHERE id = $1', [bookingId]);

    razorpayProvider.setMockDelegate({
      createOrder: async (payload) => ({
        providerOrderId: 'order_rzp_supabase_1',
        receipt: payload.orderId,
        amountInPaise: payload.amountInPaise,
        orderCurrency: 'INR',
        orderStatus: 'ACTIVE',
        paymentSessionId: null,
        keyId: process.env.RAZORPAY_KEY_ID,
      }),
      getOrderStatus: async () => ({
        providerOrderId: 'order_rzp_supabase_1',
        orderStatus: 'ACTIVE',
      }),
    });

    const orderRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId, gateway: 'razorpay' });
    expect(orderRes.status).toBe(201);
    expect(orderRes.body.data.orderId).toBe('order_rzp_supabase_1');

    // Simulate Supabase payments table where payments.provider is NULL and gateway lives in payment_attempts
    const payRowRes = await mockPool.query('SELECT id FROM payments WHERE provider_order_id = $1', ['order_rzp_supabase_1']);
    const paymentId = payRowRes.rows[0].id;
    await mockPool.query('ALTER TABLE payments ALTER COLUMN provider DROP NOT NULL').catch(() => {});
    await mockPool.query('UPDATE payments SET provider = NULL WHERE id = $1', [paymentId]);
    await mockPool.query(
      `INSERT INTO payment_attempts (payment_id, attempt_number, gateway, gateway_order_id, amount, currency, status)
       VALUES ($1, 1, 'razorpay', 'order_rzp_supabase_1', 2, 'INR', 'initiated')`,
      [paymentId],
    );

    // Direct repository lock check: provider must resolve to 'RAZORPAY'
    const locked = await new PaymentRepository().lockByProviderOrderId('order_rzp_supabase_1', mockPool);
    expect(locked).toBeTruthy();
    expect(locked.provider).toBe('RAZORPAY');

    // Verify Razorpay payment signature succeeds
    const rzpPayId = 'pay_rzp_supabase_99';
    const sig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`order_rzp_supabase_1|${rzpPayId}`)
      .digest('hex');

    const verifyRes = await request(app)
      .post('/api/v1/customer/payments/razorpay/verify')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({
        bookingId,
        razorpay_order_id: 'order_rzp_supabase_1',
        razorpay_payment_id: rzpPayId,
        razorpay_signature: sig,
      });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.verified).toBe(true);

    // Repeated verification is idempotent
    const repeatVerify = await request(app)
      .post('/api/v1/customer/payments/razorpay/verify')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({
        bookingId,
        razorpay_order_id: 'order_rzp_supabase_1',
        razorpay_payment_id: rzpPayId,
        razorpay_signature: sig,
      });
    expect(repeatVerify.status).toBe(200);
    expect(repeatVerify.body.data.alreadyProcessed).toBe(true);

    // Booking Details reflects confirmed/paid status
    const detailRes = await request(app)
      .get(`/api/v1/customer/bookings/${bookingId}`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.booking.paymentStatus).toBe('PAID');

    // Non-Razorpay (Cashfree) order must still be rejected by Razorpay verify
    const { id: cfBookingId } = seedBookingRow({ subtotal: 2, platformFee: 0, taxAmount: 0, securityDeposit: 0 });
    await mockPool.query('UPDATE bookings SET subtotal = 2 WHERE id = $1', [cfBookingId]);
    cashfreeProvider.setMockDelegate({
      createOrder: async (payload) => ({
        providerOrderId: payload.orderId,
        paymentSessionId: 'session_cf_wrong_gw',
        orderStatus: 'ACTIVE',
      }),
    });
    const cfOrderRes = await request(app)
      .post('/api/v1/customer/payments/create-order')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ bookingId: cfBookingId, gateway: 'cashfree' });
    expect(cfOrderRes.status).toBe(201);
    const cfOrderId = cfOrderRes.body.data.orderId;
    const cfSig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${cfOrderId}|pay_fake_cf`)
      .digest('hex');
    const wrongGatewayVerify = await request(app)
      .post('/api/v1/customer/payments/razorpay/verify')
      .set('Authorization', 'Bearer token-reg-customer')
      .send({
        bookingId: cfBookingId,
        razorpay_order_id: cfOrderId,
        razorpay_payment_id: 'pay_fake_cf',
        razorpay_signature: cfSig,
      });
    expect(wrongGatewayVerify.status).toBe(400);
    expect(wrongGatewayVerify.body.message).toMatch(/not associated with Razorpay/i);
  });

  it('Booking Cancellation: allows cancelling eligible payment_completed/CONFIRMED booking with refund, blocks duplicate/active/decline-paid', async () => {
    const startAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    const endAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    const paidBookingId = '40000000-0000-4000-8000-000000000971';
    const activeBookingId = '40000000-0000-4000-8000-000000000972';

    await mockPool.query(`
      INSERT INTO bookings (
        id, customer_id, vehicle_id, status, booking_status, payment_status, rental_type, start_at, end_at,
        base_amount, discount_amount, security_deposit, total_amount, subtotal
      ) VALUES
      ('${paidBookingId}', '${customer.id}', '${vehicleId}', 'PAYMENT_COMPLETED', 'CONFIRMED', 'PAID', 'DAILY', '${startAt}', '${endAt}', 500, 0, 0, 500, 500),
      ('${activeBookingId}', '${customer.id}', '${vehicleId}', 'PAYMENT_COMPLETED', 'ACTIVE', 'PAID', 'DAILY', '${startAt}', '${endAt}', 500, 0, 0, 500, 500);
    `);

    await mockPool.query(`
      INSERT INTO payments (
        id, booking_id, customer_id, provider, provider_order_id, amount, currency, status, payment_type
      ) VALUES (
        '60000000-0000-4000-8000-000000000971', '${paidBookingId}', '${customer.id}', 'RAZORPAY', 'order_cancel_paid_1', 500, 'INR', 'SUCCESS', 'BOOKING_ADVANCE'
      );
    `);

    // 1. Cancellation preview succeeds for payment_completed / CONFIRMED booking
    const previewRes = await request(app)
      .get(`/api/v1/customer/bookings/${paidBookingId}/cancellation-preview`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data.originalPaidAmount).toBe(500);
    expect(previewRes.body.data.refundAmount).toBeGreaterThan(0);

    // 2. decline-payment on a paid booking is still blocked (409)
    const declineRes = await request(app)
      .post(`/api/v1/customer/bookings/${paidBookingId}/decline-payment`)
      .set('Authorization', 'Bearer token-reg-customer');
    expect(declineRes.status).toBe(409);

    // 3. Cancel & Refund succeeds with valid UPI ID
    const cancelRes = await request(app)
      .post(`/api/v1/customer/bookings/${paidBookingId}/cancel`)
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ reason: 'Change of plans', upiId: 'customer@oksbi' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.booking.status).toBe('cancelled');
    expect(cancelRes.body.data.refund.amount).toBeGreaterThan(0);

    // 4. Repeated cancellation is rejected (no duplicate refund)
    const repeatCancel = await request(app)
      .post(`/api/v1/customer/bookings/${paidBookingId}/cancel`)
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ reason: 'Duplicate click', upiId: 'customer@oksbi' });
    expect(repeatCancel.status).toBe(400);

    // 5. Active/in-progress booking cannot be cancelled
    const activeCancel = await request(app)
      .post(`/api/v1/customer/bookings/${activeBookingId}/cancel`)
      .set('Authorization', 'Bearer token-reg-customer')
      .send({ reason: 'Too late', upiId: 'customer@oksbi' });
    expect(activeCancel.status).toBe(400);
  });
});
