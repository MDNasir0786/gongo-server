'use strict';

const request = require('supertest');
const { newDb, DataType } = require('pg-mem');
const crypto = require('crypto');
const { pool } = require('../../src/config/database');
const redisService = require('../../src/services/redis.service');
const renflairProvider = require('../../src/providers/renflair.provider');
const { logger } = require('../../src/config');
const { createApp } = require('../../src/app');
const migration = require('../../database/migrations/1726300000000_create-users-table');

describe('Integration: Designated Test-User Fixed OTP Authentication', () => {
  let app;
  let db;
  let mockPool;
  const savedEnv = {};

  const TEST_USER_PHONE = '7999290731';
  const TEST_USER_OTP = '700007';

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
        if (!statement.includes('LANGUAGE plpgsql') && !statement.includes('CREATE TRIGGER')) {
          db.public.none(statement);
        }
      },
    };
    await migration.up(pgm);

    const adapter = db.adapters.createPg();
    mockPool = new adapter.Pool();
    pool.query = mockPool.query.bind(mockPool);
    pool.connect = mockPool.connect.bind(mockPool);

    app = createApp();
  });

  beforeEach(async () => {
    await redisService.client.flushall();
    for (const key of ['NODE_ENV', 'DEV_USER_ENABLED', 'DEV_USER_PHONE', 'DEV_USER_OTP']) {
      savedEnv[key] = process.env[key];
    }
    jest.restoreAllMocks();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('1. Complete Login Flow in Production Mode (DEV_USER_ENABLED=true)', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
      process.env.DEV_USER_ENABLED = 'true';
      process.env.DEV_USER_PHONE = TEST_USER_PHONE;
      process.env.DEV_USER_OTP = TEST_USER_OTP;
    });

    it('authenticates the designated test user end-to-end with fixed OTP, issues session tokens, and never exposes OTP', async () => {
      const renflairSpy = jest.spyOn(renflairProvider, 'sendOtp').mockResolvedValue({ success: true, simulated: false });
      const infoSpy = jest.spyOn(logger, 'info');

      // Step 1: Send OTP
      const sendRes = await request(app)
        .post('/api/v1/auth/customer/send-otp')
        .send({ phone: TEST_USER_PHONE });

      expect(sendRes.status).toBe(200);
      expect(sendRes.body.success).toBe(true);
      expect(sendRes.body.data).toEqual({ expiresIn: 300, resendAfter: 30 });
      // Never expose OTP in API response
      expect(sendRes.body.data.devOtp).toBeUndefined();
      expect(sendRes.body.data.otp).toBeUndefined();
      expect(JSON.stringify(sendRes.body)).not.toContain(TEST_USER_OTP);
      // SMS gateway is skipped for designated test user
      expect(renflairSpy).not.toHaveBeenCalled();

      // Plaintext OTP is never stored in Redis
      const stateRaw = await redisService.client.get(`customer:otp:${TEST_USER_PHONE}`);
      expect(stateRaw).toBeDefined();
      expect(stateRaw).not.toContain(TEST_USER_OTP);

      // Step 2: Verify fixed OTP
      const verifyRes = await request(app)
        .post('/api/v1/auth/customer/verify-otp')
        .send({ phone: TEST_USER_PHONE, otp: TEST_USER_OTP });

      expect(verifyRes.status).toBe(200);
      expect(verifyRes.body.success).toBe(true);
      expect(verifyRes.body.data.user).toMatchObject({
        phone: TEST_USER_PHONE,
        role: 'customer',
      });
      expect(verifyRes.body.data.accessToken).toBeDefined();
      expect(verifyRes.body.data.refreshToken).toBeDefined();

      // Step 3: Access protected endpoint with issued session token
      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${verifyRes.body.data.accessToken}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.success).toBe(true);
      expect(meRes.body.data.role).toBe('customer');

      // Audit logs emitted
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('Designated test user OTP session initiated'),
        expect.objectContaining({ auditEvent: 'DESIGNATED_TEST_USER_OTP_SENT' }),
      );
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('Designated test user authenticated'),
        expect.objectContaining({ auditEvent: 'DESIGNATED_TEST_USER_LOGIN_SUCCESS' }),
      );
    });

    it('rejects incorrect OTPs for the designated test user and enforces 3-attempt lockout', async () => {
      const warnSpy = jest.spyOn(logger, 'warn');

      await request(app)
        .post('/api/v1/auth/customer/send-otp')
        .send({ phone: TEST_USER_PHONE });

      const wrong1 = await request(app)
        .post('/api/v1/auth/customer/verify-otp')
        .send({ phone: TEST_USER_PHONE, otp: '111111' });
      expect(wrong1.status).toBe(400);
      expect(wrong1.body.code).toBe('INVALID_OTP');
      expect(wrong1.body.data).toEqual({ attemptsRemaining: 2 });

      const wrong2 = await request(app)
        .post('/api/v1/auth/customer/verify-otp')
        .send({ phone: TEST_USER_PHONE, otp: '222222' });
      expect(wrong2.status).toBe(400);
      expect(wrong2.body.code).toBe('INVALID_OTP');
      expect(wrong2.body.data).toEqual({ attemptsRemaining: 1 });

      const wrong3 = await request(app)
        .post('/api/v1/auth/customer/verify-otp')
        .send({ phone: TEST_USER_PHONE, otp: '333333' });
      expect(wrong3.status).toBe(400);
      expect(wrong3.body.code).toBe('OTP_ATTEMPTS_EXCEEDED');

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Designated test user OTP verification failed'),
        expect.objectContaining({ auditEvent: 'DESIGNATED_TEST_USER_OTP_FAILED' }),
      );
    });

    it('enforces 30s resend cooldown and rate limiting for the designated test user', async () => {
      const first = await request(app)
        .post('/api/v1/auth/customer/send-otp')
        .send({ phone: TEST_USER_PHONE });
      expect(first.status).toBe(200);

      const second = await request(app)
        .post('/api/v1/auth/customer/send-otp')
        .send({ phone: TEST_USER_PHONE });
      expect(second.status).toBe(429);
      expect(second.body.code).toBe('AUTH_COOLDOWN_ACTIVE');
    });

    it('preserves normal OTP flow for other phone numbers and rejects the fixed OTP for them', async () => {
      const otherPhone = '9876543210';
      let dispatchedOtp = null;
      const renflairSpy = jest.spyOn(renflairProvider, 'sendOtp').mockImplementation(async ({ otp }) => {
        dispatchedOtp = otp;
        return { success: true, simulated: false };
      });

      const sendRes = await request(app)
        .post('/api/v1/auth/customer/send-otp')
        .send({ phone: otherPhone });

      expect(sendRes.status).toBe(200);
      expect(renflairSpy).toHaveBeenCalledTimes(1);
      expect(dispatchedOtp).toMatch(/^\d{6}$/);

      // Rejects fixed test OTP for non-test phone (unless random happened to collide)
      if (dispatchedOtp !== TEST_USER_OTP) {
        const wrongVerify = await request(app)
          .post('/api/v1/auth/customer/verify-otp')
          .send({ phone: otherPhone, otp: TEST_USER_OTP });
        expect(wrongVerify.status).toBe(400);
        expect(wrongVerify.body.code).toBe('INVALID_OTP');
      }

      // Normal user logs in successfully with their dispatched OTP
      const okVerify = await request(app)
        .post('/api/v1/auth/customer/verify-otp')
        .send({ phone: otherPhone, otp: dispatchedOtp });
      expect(okVerify.status).toBe(200);
      expect(okVerify.body.data.accessToken).toBeDefined();
      expect(okVerify.body.data.user.phone).toBe(otherPhone);
    });
  });

  describe('2. Disabled Configuration (DEV_USER_ENABLED=false)', () => {
    it('does not allow fixed OTP login when DEV_USER_ENABLED=false', async () => {
      process.env.NODE_ENV = 'production';
      process.env.DEV_USER_ENABLED = 'false';
      process.env.DEV_USER_PHONE = TEST_USER_PHONE;
      process.env.DEV_USER_OTP = TEST_USER_OTP;

      let dispatchedOtp = null;
      const renflairSpy = jest.spyOn(renflairProvider, 'sendOtp').mockImplementation(async ({ otp }) => {
        dispatchedOtp = otp;
        return { success: true, simulated: false };
      });

      const sendRes = await request(app)
        .post('/api/v1/auth/customer/send-otp')
        .send({ phone: TEST_USER_PHONE });

      expect(sendRes.status).toBe(200);
      expect(renflairSpy).toHaveBeenCalledTimes(1);

      if (dispatchedOtp !== TEST_USER_OTP) {
        const verifyRes = await request(app)
          .post('/api/v1/auth/customer/verify-otp')
          .send({ phone: TEST_USER_PHONE, otp: TEST_USER_OTP });
        expect(verifyRes.status).toBe(400);
        expect(verifyRes.body.code).toBe('INVALID_OTP');
      }
    });
  });

  describe('3. Production Safeguards & Env Validation', () => {
    const baseProdEnv = {
      NODE_ENV: 'production',
      CASHFREE_APP_ID: 'real_app_id',
      CASHFREE_SECRET_KEY: 'real_secret_key',
      CASHFREE_ENV: 'PRODUCTION',
      CUSTOMER_DEV_AUTH_ENABLED: 'false',
      DEV_DUMMY_PAYMENT_ENABLED: 'false',
      USE_REDIS_MOCK: 'false',
      AADHAAR_HMAC_SECRET: 'a_very_secure_production_hmac_secret_with_at_least_32_chars',
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'placeholder-service-role-key-000000000000000000000000',
    };

    const loadCustomerEnv = (overrides) => {
      const backup = { ...process.env };
      try {
        Object.assign(process.env, baseProdEnv, overrides);
        let loaded;
        jest.isolateModules(() => {
          // eslint-disable-next-line global-require
          loaded = require('../../src/config/env');
        });
        return loaded;
      } finally {
        process.env = backup;
      }
    };

    it('allows DEV_USER_ENABLED=true in NODE_ENV=production when phone and OTP are valid', () => {
      const loaded = loadCustomerEnv({
        DEV_USER_ENABLED: 'true',
        DEV_USER_PHONE: TEST_USER_PHONE,
        DEV_USER_OTP: TEST_USER_OTP,
      });
      expect(loaded.NODE_ENV).toBe('production');
      expect(loaded.DEV_USER_ENABLED).toBe(true);
      expect(loaded.DEV_USER_PHONE).toBe(TEST_USER_PHONE);
      expect(loaded.DEV_USER_OTP).toBe(TEST_USER_OTP);
    });

    it('fails closed when DEV_USER_ENABLED=true but DEV_USER_PHONE or DEV_USER_OTP is invalid', () => {
      expect(() => loadCustomerEnv({
        DEV_USER_ENABLED: 'true',
        DEV_USER_PHONE: 'invalid',
        DEV_USER_OTP: TEST_USER_OTP,
      })).toThrow(/DEV_USER_PHONE/);

      expect(() => loadCustomerEnv({
        DEV_USER_ENABLED: 'true',
        DEV_USER_PHONE: TEST_USER_PHONE,
        DEV_USER_OTP: '123',
      })).toThrow(/DEV_USER_OTP/);
    });

    it('keeps CUSTOMER_DEV_AUTH_ENABLED blocked in NODE_ENV=production', () => {
      expect(() => loadCustomerEnv({
        CUSTOMER_DEV_AUTH_ENABLED: 'true',
        DEV_USER_ENABLED: 'false',
      })).toThrow(/CUSTOMER_DEV_AUTH_ENABLED must not be enabled in production/);
    });
  });
});
