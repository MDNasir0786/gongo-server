'use strict';

/* eslint-disable global-require */

const DeviceTokenRepository = require('../../../src/repositories/device-token.repository');
const NotificationService = require('../../../src/services/notification.service');
const firebaseProvider = require('../../../src/services/notification/providers/firebase.provider');
const { setMockFirebaseMessaging } = require('../../../src/config/firebase');
const logger = require('../../../src/config/logger');
const { NOTIFICATION_STATUS, NOTIFICATION_TYPES } = require('../../../src/constants/notification');

describe('NotificationService, DeviceTokenRepository & FCM Delivery Unit Tests', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    firebaseProvider.setMockDelegate(null);
    setMockFirebaseMessaging(null);
  });

  describe('DeviceTokenRepository.upsertToken (user_devices 42P10 fallback)', () => {
    it('updates existing user_devices row when ON CONFLICT (device_token) lacks unique constraint (42P10)', async () => {
      const repo = new DeviceTokenRepository();
      const constraintErr = new Error('there is no unique or exclusion constraint matching the ON CONFLICT specification');
      constraintErr.code = '42P10';

      const updatedRow = {
        id: 'dev-uuid-1',
        user_id: 'cust-1',
        platform: 'android',
        app_version: '1.0.0',
        device_id: 'hw-1',
        is_active: true,
        last_seen_at: new Date('2026-12-09T05:00:00Z'),
        created_at: new Date('2026-12-09T04:00:00Z'),
        updated_at: new Date('2026-12-09T05:00:00Z'),
      };

      const mockClient = {
        query: jest.fn()
          .mockRejectedValueOnce(constraintErr)
          .mockResolvedValueOnce({ rows: [updatedRow] }),
      };

      const result = await repo.upsertToken({
        customerId: 'cust-1',
        deviceToken: 'fcm-secret-token-value-12345',
        platform: 'ANDROID',
        appVersion: '1.0.0',
        deviceId: 'hw-1',
      }, mockClient);

      expect(mockClient.query).toHaveBeenCalledTimes(2);
      expect(mockClient.query.mock.calls[1][0]).toContain('UPDATE user_devices');
      expect(result).toEqual(expect.objectContaining({
        id: 'dev-uuid-1',
        platform: 'android',
        appVersion: '1.0.0',
        isActive: true,
      }));
    });

    it('inserts new user_devices row when 42P10 fallback UPDATE matches zero rows', async () => {
      const repo = new DeviceTokenRepository();
      const constraintErr = new Error('there is no unique or exclusion constraint matching the ON CONFLICT specification');
      constraintErr.code = '42P10';

      const insertedRow = {
        id: 'dev-uuid-2',
        user_id: 'cust-2',
        platform: 'android',
        app_version: '1.0.0',
        device_id: null,
        is_active: true,
        last_seen_at: new Date('2026-12-09T05:00:00Z'),
        created_at: new Date('2026-12-09T05:00:00Z'),
        updated_at: new Date('2026-12-09T05:00:00Z'),
      };

      const mockClient = {
        query: jest.fn()
          .mockRejectedValueOnce(constraintErr)
          .mockResolvedValueOnce({ rows: [] })
          .mockResolvedValueOnce({ rows: [insertedRow] }),
      };

      const result = await repo.upsertToken({
        customerId: 'cust-2',
        deviceToken: 'fcm-secret-token-value-99999',
        platform: 'ANDROID',
        appVersion: '1.0.0',
      }, mockClient);

      expect(mockClient.query).toHaveBeenCalledTimes(3);
      expect(mockClient.query.mock.calls[2][0]).toContain('INSERT INTO user_devices');
      expect(mockClient.query.mock.calls[2][0]).toContain('WHERE NOT EXISTS');
      expect(result.id).toBe('dev-uuid-2');
      expect(result.isActive).toBe(true);
    });

    it('handles concurrent insert race during 42P10 fallback by retrying UPDATE cleanly', async () => {
      const repo = new DeviceTokenRepository();
      const constraintErr = new Error('there is no unique or exclusion constraint matching the ON CONFLICT specification');
      constraintErr.code = '42P10';

      const syncedRow = {
        id: 'dev-uuid-race',
        user_id: 'cust-race',
        platform: 'android',
        app_version: '1.0.0',
        device_id: null,
        is_active: true,
        last_seen_at: new Date('2026-12-09T05:00:00Z'),
        created_at: new Date('2026-12-09T05:00:00Z'),
        updated_at: new Date('2026-12-09T05:00:00Z'),
      };

      const mockClient = {
        query: jest.fn()
          .mockRejectedValueOnce(constraintErr) // ON CONFLICT fails with 42P10
          .mockResolvedValueOnce({ rows: [] }) // initial UPDATE misses
          .mockResolvedValueOnce({ rows: [] }) // INSERT yields to concurrent writer
          .mockResolvedValueOnce({ rows: [syncedRow] }), // retried UPDATE succeeds
      };

      const result = await repo.upsertToken({
        customerId: 'cust-race',
        deviceToken: 'fcm-concurrent-secret-token-000',
        platform: 'ANDROID',
        appVersion: '1.0.0',
      }, mockClient);

      expect(mockClient.query).toHaveBeenCalledTimes(4);
      expect(mockClient.query.mock.calls[3][0]).toContain('UPDATE user_devices');
      expect(result.id).toBe('dev-uuid-race');
      expect(result.isActive).toBe(true);
    });
  });

  describe('NotificationService.sendNotification (booking-triggered FCM & in-app preservation)', () => {
    it('creates in-app notification, sends FCM with enriched data, deactivates invalid tokens, and never logs tokens', async () => {
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      const secretTokenValid = 'fcm-valid-device-token-secret-abc';
      const secretTokenStale = 'fcm-stale-device-token-secret-xyz';

      const mockDeviceRepo = {
        findActiveByCustomerId: jest.fn().mockResolvedValue([
          { id: 'd1', deviceToken: secretTokenValid, platform: 'android' },
          { id: 'd2', deviceToken: secretTokenStale, platform: 'android' },
        ]),
        deactivateByTokens: jest.fn().mockResolvedValue(1),
      };

      const createdNotif = {
        id: 'notif-booking-1',
        customerId: 'cust-123',
        type: NOTIFICATION_TYPES.BOOKING_CREATED,
        title: 'Booking Created',
        body: 'Your booking is created',
        data: { bookingId: 'bk-123' },
        status: NOTIFICATION_STATUS.PENDING,
      };

      const mockNotifRepo = {
        create: jest.fn().mockResolvedValue({ ...createdNotif }),
        updateDeliveryStatus: jest.fn().mockResolvedValue({}),
      };

      const mockProvider = {
        sendMulticast: jest.fn().mockResolvedValue({
          successCount: 1,
          failureCount: 1,
          invalidTokens: [secretTokenStale],
          errorCodes: ['messaging/registration-token-not-registered'],
        }),
      };

      const service = new NotificationService.constructor(
        mockDeviceRepo,
        mockNotifRepo,
        mockProvider,
      );

      const res = await service.sendNotification({
        customerId: 'cust-123',
        type: NOTIFICATION_TYPES.BOOKING_CREATED,
        title: 'Booking Created',
        body: 'Your booking is created',
        data: { bookingId: 'bk-123', bookingReference: 'BK-001' },
      });

      expect(mockNotifRepo.create).toHaveBeenCalledTimes(1);
      expect(mockProvider.sendMulticast).toHaveBeenCalledWith(
        expect.objectContaining({
          tokens: [secretTokenValid, secretTokenStale],
          title: 'Booking Created',
          data: expect.objectContaining({
            bookingId: 'bk-123',
            bookingReference: 'BK-001',
            type: NOTIFICATION_TYPES.BOOKING_CREATED,
            notificationId: 'notif-booking-1',
          }),
        }),
      );
      expect(mockDeviceRepo.deactivateByTokens).toHaveBeenCalledWith([secretTokenStale]);
      expect(res.status).toBe(NOTIFICATION_STATUS.SENT);

      const allLogs = JSON.stringify([
        ...infoSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
      ]);
      expect(allLogs).not.toContain(secretTokenValid);
      expect(allLogs).not.toContain(secretTokenStale);
    });

    it('preserves in-app notification and logs error when FCM fails (e.g. FCM_NOT_INITIALIZED)', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      const mockDeviceRepo = {
        findActiveByCustomerId: jest.fn().mockResolvedValue([
          { id: 'd1', deviceToken: 'fcm-token-secret-111', platform: 'android' },
        ]),
        deactivateByTokens: jest.fn(),
      };

      const mockNotifRepo = {
        create: jest.fn().mockResolvedValue({
          id: 'notif-fail-1',
          customerId: 'cust-456',
          type: NOTIFICATION_TYPES.BOOKING_CREATED,
          title: 'Booking Created',
          body: 'Created',
          status: NOTIFICATION_STATUS.PENDING,
        }),
        updateDeliveryStatus: jest.fn().mockResolvedValue({}),
      };

      const mockProvider = {
        sendMulticast: jest.fn().mockResolvedValue({
          successCount: 0,
          failureCount: 1,
          invalidTokens: [],
          reason: 'FCM_NOT_INITIALIZED',
        }),
      };

      const service = new NotificationService.constructor(
        mockDeviceRepo,
        mockNotifRepo,
        mockProvider,
      );

      const res = await service.sendNotification({
        customerId: 'cust-456',
        type: NOTIFICATION_TYPES.BOOKING_CREATED,
        title: 'Booking Created',
        body: 'Created',
        data: { bookingId: 'bk-456' },
      });

      expect(res.id).toBe('notif-fail-1');
      expect(res.status).toBe(NOTIFICATION_STATUS.FAILED);
      expect(mockNotifRepo.updateDeliveryStatus).toHaveBeenCalledWith('notif-fail-1', {
        status: NOTIFICATION_STATUS.FAILED,
        failureReason: 'FCM_NOT_INITIALIZED',
      });
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('FCM push notification delivery failed'),
        expect.objectContaining({
          customerId: 'cust-456',
          notificationId: 'notif-fail-1',
          reason: 'FCM_NOT_INITIALIZED',
        }),
      );
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('fcm-token-secret-111');
    });

    it('preserves in-app notification and logs warning when customer has no active device tokens', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      const mockDeviceRepo = {
        findActiveByCustomerId: jest.fn().mockResolvedValue([]),
      };
      const mockNotifRepo = {
        create: jest.fn().mockResolvedValue({
          id: 'notif-no-dev',
          customerId: 'cust-789',
          type: NOTIFICATION_TYPES.BOOKING_CREATED,
          status: NOTIFICATION_STATUS.PENDING,
        }),
      };
      const mockProvider = {
        sendMulticast: jest.fn(),
      };

      const service = new NotificationService.constructor(
        mockDeviceRepo,
        mockNotifRepo,
        mockProvider,
      );

      const res = await service.sendNotification({
        customerId: 'cust-789',
        type: NOTIFICATION_TYPES.BOOKING_CREATED,
        title: 'Booking Created',
        body: 'Created',
      });

      expect(res.status).toBe(NOTIFICATION_STATUS.PENDING);
      expect(mockProvider.sendMulticast).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('No active device tokens'),
        expect.objectContaining({
          customerId: 'cust-789',
          notificationId: 'notif-no-dev',
        }),
      );
    });
  });

  describe('FirebaseNotificationProvider Android priority & error reporting', () => {
    it('sets high Android priority and returns errorCodes without logging tokens on FCM failure', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const secretToken = 'fcm-secret-token-xyz-987';

      let capturedMessage = null;
      const mockMessaging = {
        sendEachForMulticast: jest.fn().mockImplementation(async (msg) => {
          capturedMessage = msg;
          return {
            successCount: 0,
            failureCount: 1,
            responses: [
              {
                success: false,
                error: { code: 'messaging/mismatched-credential', message: 'SenderId mismatch' },
              },
            ],
          };
        }),
      };
      setMockFirebaseMessaging(mockMessaging);

      const res = await firebaseProvider.sendMulticast({
        tokens: [secretToken],
        title: 'Booking Created',
        body: 'Booking created',
        data: { bookingId: 'bk-1', type: 'BOOKING_CREATED' },
      });

      expect(capturedMessage.android.priority).toBe('high');
      expect(res.successCount).toBe(0);
      expect(res.failureCount).toBe(1);
      expect(res.errorCodes).toEqual(['messaging/mismatched-credential']);
      expect(res.reason).toBe('messaging/mismatched-credential');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretToken);
    });
  });
});
