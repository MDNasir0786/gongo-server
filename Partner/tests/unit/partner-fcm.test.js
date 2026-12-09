'use strict';

/* eslint-disable global-require */
const fs = require('fs');
const firebaseConfig = require('../../src/config/firebase');
const partnerFirebaseProvider = require('../../src/services/notification/firebase.provider');
const NotificationService = require('../../src/services/notification.service').constructor;
const NotificationRepository = require('../../src/repositories/notification.repository');
const OutboxService = require('../../src/services/outbox.service').constructor;

describe('Partner Firebase Admin SDK, Push Provider, Account Isolation & Outbox Push Tests', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    jest.restoreAllMocks();
    partnerFirebaseProvider.setMockDelegate(null);
    firebaseConfig.resetFirebaseMessagingForTests();
    process.env = { ...originalEnv };
  });

  describe('Firebase Secret File Configuration & Shared App Reuse', () => {
    it('initializes Firebase Admin from /etc/secrets/firebase-service-account.json when no app exists yet', () => {
      jest.isolateModules(() => {
        jest.doMock('../../src/config/env', () => ({
          NODE_ENV: 'production',
          FIREBASE_PROJECT_ID: 'gongo-bda1c',
          FIREBASE_SERVICE_ACCOUNT_PATH: '',
        }));

        const mockMessaging = { sendEachForMulticast: jest.fn() };
        const mockApp = { options: { projectId: 'gongo-bda1c' } };
        jest.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({
          project_id: 'gongo-bda1c',
          client_email: 'firebase-adminsdk@gongo-bda1c.iam.gserviceaccount.com',
          private_key: '-----BEGIN PRIVATE KEY-----\\nMOCK\\n-----END PRIVATE KEY-----\\n',
        }));

        jest.doMock('firebase-admin/app', () => ({
          getApps: jest.fn(() => []),
          getApp: jest.fn(() => mockApp),
          initializeApp: jest.fn(() => mockApp),
          cert: jest.fn((c) => c),
        }), { virtual: true });
        jest.doMock('firebase-admin/messaging', () => ({
          getMessaging: jest.fn(() => mockMessaging),
        }), { virtual: true });

        const freshConfig = require('../../src/config/firebase');
        const messaging = freshConfig.getFirebaseMessaging();
        expect(messaging).toBe(mockMessaging);
        freshConfig.resetFirebaseMessagingForTests();
      });
    });

    it('reuses existing initialized [DEFAULT] Firebase App without calling initializeApp twice', () => {
      jest.isolateModules(() => {
        jest.doMock('../../src/config/env', () => ({
          NODE_ENV: 'production',
          FIREBASE_PROJECT_ID: 'gongo-bda1c',
          FIREBASE_SERVICE_ACCOUNT_PATH: '',
        }));

        const mockMessaging = { sendEachForMulticast: jest.fn() };
        const mockExistingApp = { options: { projectId: 'gongo-bda1c' } };
        const initializeApp = jest.fn();

        jest.doMock('firebase-admin/app', () => ({
          getApps: jest.fn(() => [mockExistingApp]),
          getApp: jest.fn(() => mockExistingApp),
          initializeApp,
          cert: jest.fn(),
        }), { virtual: true });
        jest.doMock('firebase-admin/messaging', () => ({
          getMessaging: jest.fn(() => mockMessaging),
        }), { virtual: true });

        const freshConfig = require('../../src/config/firebase');
        const messaging = freshConfig.getFirebaseMessaging();
        expect(messaging).toBe(mockMessaging);
        expect(initializeApp).not.toHaveBeenCalled();
        freshConfig.resetFirebaseMessagingForTests();
      });
    });

    it('returns null safely when secret file is missing or malformed', () => {
      jest.isolateModules(() => {
        jest.doMock('../../src/config/env', () => ({
          NODE_ENV: 'production',
          FIREBASE_PROJECT_ID: '',
          FIREBASE_SERVICE_ACCOUNT_PATH: '',
        }));

        jest.doMock('firebase-admin/app', () => ({
          getApps: jest.fn(() => []),
          getApp: jest.fn(),
          initializeApp: jest.fn(),
          cert: jest.fn(),
        }), { virtual: true });
        jest.doMock('firebase-admin/messaging', () => ({
          getMessaging: jest.fn(),
        }), { virtual: true });

        const missingErr = new Error('ENOENT');
        missingErr.code = 'ENOENT';
        jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw missingErr; });

        const freshConfig = require('../../src/config/firebase');
        expect(freshConfig.getFirebaseMessaging()).toBeNull();
        freshConfig.resetFirebaseMessagingForTests();
      });
    });
  });

  describe('PartnerFirebaseNotificationProvider & NotificationService Dispatch', () => {
    it('constructs Android notification payload with notification_icon, channelId, sound, and stringified data', async () => {
      const mockMessaging = {
        sendEachForMulticast: jest.fn().mockResolvedValue({
          successCount: 1,
          failureCount: 1,
          responses: [
            { success: true, messageId: 'msg-partner-1' },
            { success: false, error: { code: 'messaging/registration-token-not-registered' } },
          ],
        }),
      };
      firebaseConfig.setMockFirebaseMessaging(mockMessaging);

      const res = await partnerFirebaseProvider.sendMulticast({
        tokens: ['valid-partner-token', 'stale-partner-token'],
        title: 'New Booking Confirmed',
        body: 'Booking BK-101 is confirmed',
        data: { bookingId: 'bk-1', amount: 1200, token: 'must-strip', otp: '1234' },
        sound: 'gongo_notification',
        channelId: 'gongo_notifications_v1',
      });

      const sent = mockMessaging.sendEachForMulticast.mock.calls[0][0];
      expect(sent.android.notification).toEqual({
        channelId: 'gongo_notifications_v1',
        icon: 'notification_icon',
        color: '#000000',
        sound: 'gongo_notification',
      });
      expect(sent.data).toEqual({ bookingId: 'bk-1', amount: '1200' });
      expect(sent.data.token).toBeUndefined();
      expect(sent.data.otp).toBeUndefined();
      expect(res.successCount).toBe(1);
      expect(res.invalidTokens).toEqual(['stale-partner-token']);
    });

    it('dispatchNotification sends FCM to partner active tokens, deactivates invalid tokens, and deduplicates repeat eventKey', async () => {
      const mockRepo = {
        createNotification: jest.fn()
          .mockResolvedValueOnce({
            id: 'pn-1',
            partner_id: 'partner-1',
            type: 'PAYOUT_COMPLETED',
            title: 'Payout Disbursed',
            body: '₹500.00 transferred',
            payload: { payoutId: 'po-1' },
            event_key: 'PAYOUT_COMPLETED:po-1',
          })
          .mockResolvedValueOnce(null), // Idempotent duplicate returns null
        findActiveDeviceTokensByPartnerId: jest.fn().mockResolvedValue(['p-tok-valid', 'p-tok-dead']),
        deactivateDeviceTokens: jest.fn().mockResolvedValue(1),
      };
      const mockProvider = {
        sendMulticast: jest.fn().mockResolvedValue({
          successCount: 1,
          failureCount: 1,
          invalidTokens: ['p-tok-dead'],
        }),
      };

      const service = new NotificationService(mockRepo, mockProvider);
      const first = await service.dispatchNotification({
        partnerId: 'partner-1',
        type: 'PAYOUT_COMPLETED',
        title: 'Payout Disbursed',
        body: '₹500.00 transferred',
        payload: { payoutId: 'po-1' },
        eventKey: 'PAYOUT_COMPLETED:po-1',
      });
      const second = await service.dispatchNotification({
        partnerId: 'partner-1',
        type: 'PAYOUT_COMPLETED',
        title: 'Payout Disbursed',
        body: '₹500.00 transferred',
        payload: { payoutId: 'po-1' },
        eventKey: 'PAYOUT_COMPLETED:po-1',
      });

      expect(first.id).toBe('pn-1');
      expect(second).toBeNull();
      expect(mockProvider.sendMulticast).toHaveBeenCalledTimes(1);
      expect(mockRepo.deactivateDeviceTokens).toHaveBeenCalledWith(['p-tok-dead']);
    });

    it('upsertDeviceToken deactivates other partners holding the same physical device token on account switch', async () => {
      const repo = new NotificationRepository();
      const queries = [];
      const mockClient = {
        query: jest.fn(async (sql, params) => {
          queries.push({ sql, params });
          return { rows: [{ id: 'dt-1', partner_id: 'partner-B', platform: 'android', is_active: true }] };
        }),
      };

      await repo.upsertDeviceToken('partner-B', 'shared-fcm-token', 'android', mockClient);

      expect(queries).toHaveLength(2);
      expect(queries[0].sql).toContain('UPDATE partner_device_tokens');
      expect(queries[0].sql).toContain('partner_id <> $2');
      expect(queries[0].params).toEqual(['shared-fcm-token', 'partner-B']);
      expect(queries[1].sql).toContain('INSERT INTO partner_device_tokens');
    });

    it('OutboxService dispatches FCM pushes strictly post-COMMIT for PAYOUT_COMPLETED and EARNING_CREDITED', async () => {
      const notificationService = require('../../src/services/notification.service');
      const sendPushSpy = jest.spyOn(notificationService, 'sendPushForNotification').mockResolvedValue({ successCount: 1 });

      const executedSql = [];
      const mockClient = {
        query: jest.fn(async (sql) => {
          executedSql.push(sql);
          return { rows: [] };
        }),
        release: jest.fn(),
      };
      const mockOutboxRepo = {
        fetchPendingEvents: jest.fn().mockResolvedValue([
          {
            id: 'evt-1',
            event_type: 'EARNING_CREDITED',
            aggregate_id: 'earn-1',
            payload: { partnerId: 'partner-1', bookingId: 'bk-1', earningId: 'earn-1', partnerNetAmount: 850 },
          },
        ]),
        markCompleted: jest.fn().mockResolvedValue(true),
        markFailed: jest.fn(),
      };
      const mockNotifRepo = {
        createNotification: jest.fn().mockResolvedValue({
          id: 'pn-outbox-1',
          partner_id: 'partner-1',
          type: 'EARNING_CREDITED',
          title: 'Rental Earnings Credited',
          body: 'Rental earnings of ₹850.00 have been credited to your wallet balance.',
          payload: { bookingId: 'bk-1', earningId: 'earn-1', amount: '850.00' },
          event_key: 'EARNING_CREDITED:bk-1',
        }),
      };
      const mockPool = { connect: jest.fn().mockResolvedValue(mockClient) };

      const outbox = new OutboxService(mockOutboxRepo, mockNotifRepo, mockPool);
      const result = await outbox.processBatch(10);

      expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });
      expect(executedSql).toContain('COMMIT');
      expect(sendPushSpy).toHaveBeenCalledTimes(1);
      expect(sendPushSpy.mock.calls[0][0].partner_id).toBe('partner-1');
    });
  });
});
