'use strict';

const request = require('supertest');
const { createApp } = require('../../src/app');
const { setMockFirebaseAuth } = require('../../src/providers/supabase');
const PartnerRepository = require('../../src/repositories/partner.repository');
const notificationService = require('../../src/services/notification.service');

describe('Integration: Partner Notifications & Device Token APIs (Phase 13)', () => {
  let app;
  let mockAuth;

  const partner1Id = '11111111-1111-4111-a111-111111111111';
  const partner2Id = '22222222-2222-4222-a222-222222222222';
  const notif1Id = '66666666-6666-4666-a666-666666666666';

  beforeAll(() => {
    app = createApp();
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();

    mockAuth = {
      verifyIdToken: jest.fn(async (token) => {
        if (token === 'partner-1-token') {
          return { uid: 'uid-partner-1', phone_number: '+919876543210' };
        }
        if (token === 'partner-2-token') {
          return { uid: 'uid-partner-2', phone_number: '+919876543211' };
        }
        const err = new Error('Invalid token');
        err.code = 'auth/invalid-id-token';
        throw err;
      }),
      revokeRefreshTokens: jest.fn().mockResolvedValue(true),
    };
    setMockFirebaseAuth(mockAuth);

    PartnerRepository.setMockPartnerResolver((idOrAuth) => {
      if (idOrAuth === 'uid-partner-1' || idOrAuth === partner1Id) {
        return {
          id: partner1Id,
          partnerId: partner1Id,
          userId: 'user-partner-1',
          auth_id: 'uid-partner-1',
          role: 'PARTNER',
          is_active: true,
        };
      }
      if (idOrAuth === 'uid-partner-2' || idOrAuth === partner2Id) {
        return {
          id: partner2Id,
          partnerId: partner2Id,
          userId: 'user-partner-2',
          auth_id: 'uid-partner-2',
          role: 'PARTNER',
          is_active: true,
        };
      }
      return null;
    });
  });

  afterAll(() => {
    PartnerRepository.setMockPartnerResolver(null);
  });

  describe('GET /api/v1/partner/notifications', () => {
    it('returns paginated list of notifications for authenticated partner', async () => {
      jest.spyOn(notificationService, 'getNotifications').mockResolvedValue({
        items: [
          {
            id: notif1Id,
            partnerId: partner1Id,
            type: 'POST_RENTAL_SETTLEMENT_SUCCESS',
            title: 'Settlement Received',
            body: 'Charges received',
            payload: {},
            readAt: null,
            isRead: false,
            createdAt: '2026-03-01T10:00:00.000Z',
          },
        ],
        pagination: {
          page: 1,
          limit: 20,
          totalItems: 1,
          totalPages: 1,
          hasNextPage: false,
          hasPrevPage: false,
        },
      });

      const res = await request(app)
        .get('/api/v1/partner/notifications')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.items).toHaveLength(1);
      expect(res.body.data.items[0].id).toBe(notif1Id);
    });

    it('rejects unauthenticated requests with 401', async () => {
      await request(app)
        .get('/api/v1/partner/notifications')
        .expect(401);
    });
  });

  describe('GET /api/v1/partner/notifications/unread-count', () => {
    it('returns unread count', async () => {
      jest.spyOn(notificationService, 'getUnreadCount').mockResolvedValue({ unreadCount: 3 });

      const res = await request(app)
        .get('/api/v1/partner/notifications/unread-count')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.unreadCount).toBe(3);
    });
  });

  describe('PATCH /api/v1/partner/notifications/:notificationId/read', () => {
    it('marks notification as read', async () => {
      jest.spyOn(notificationService, 'markAsRead').mockResolvedValue({
        id: notif1Id,
        partnerId: partner1Id,
        isRead: true,
      });

      const res = await request(app)
        .patch(`/api/v1/partner/notifications/${notif1Id}/read`)
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.isRead).toBe(true);
    });
  });

  describe('PATCH /api/v1/partner/notifications/read-all', () => {
    it('marks all notifications as read', async () => {
      jest.spyOn(notificationService, 'markAllAsRead').mockResolvedValue({ updatedCount: 5 });

      const res = await request(app)
        .patch('/api/v1/partner/notifications/read-all')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.updatedCount).toBe(5);
    });
  });

  describe('Device Token APIs', () => {
    it('POST /api/v1/partner/notifications/device-token registers FCM device token', async () => {
      jest.spyOn(notificationService, 'registerDeviceToken').mockResolvedValue({
        id: 'tok-1',
        partnerId: partner1Id,
        platform: 'android',
        isActive: true,
      });

      const res = await request(app)
        .post('/api/v1/partner/notifications/device-token')
        .set('Authorization', 'Bearer partner-1-token')
        .send({ token: 'test-fcm-token', platform: 'android' })
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.id).toBe('tok-1');
    });

    it('DELETE /api/v1/partner/notifications/device-token removes token', async () => {
      jest.spyOn(notificationService, 'removeDeviceToken').mockResolvedValue({ removed: true });

      const res = await request(app)
        .delete('/api/v1/partner/notifications/device-token')
        .set('Authorization', 'Bearer partner-1-token')
        .send({ token: 'test-fcm-token' })
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.removed).toBe(true);
    });
  });

  describe('Partner Isolation, Pagination & Read Sync (without FCM)', () => {
    it('isolates notifications per partner, paginates newest-first, filters unread, and updates unreadCount on read', async () => {
      const store = [
        {
          id: '77777777-7777-4777-a777-777777777701',
          partner_id: partner1Id,
          type: 'BOOKING_CREATED',
          title: 'Oldest Booking',
          body: 'Booking 1',
          payload: { bookingId: 'b1' },
          read_at: null,
          event_key: 'k1',
          created_at: '2026-12-09T08:00:00.000Z',
        },
        {
          id: '77777777-7777-4777-a777-777777777702',
          partner_id: partner1Id,
          type: 'BOOKING_CONFIRMED',
          title: 'Confirmed Booking',
          body: 'Booking 2',
          payload: { bookingId: 'b2' },
          read_at: '2026-12-09T09:00:00.000Z',
          event_key: 'k2',
          created_at: '2026-12-09T09:00:00.000Z',
        },
        {
          id: '77777777-7777-4777-a777-777777777703',
          partner_id: partner1Id,
          type: 'BOOKING_CANCELLED',
          title: 'Newest Cancellation',
          body: 'Booking 3',
          payload: { bookingId: 'b3' },
          read_at: null,
          event_key: 'k3',
          created_at: '2026-12-09T10:00:00.000Z',
        },
        {
          id: '88888888-8888-4888-a888-888888888801',
          partner_id: partner2Id,
          type: 'BOOKING_CONFIRMED',
          title: 'Partner 2 Only',
          body: 'Private P2',
          payload: { bookingId: 'b4' },
          read_at: null,
          event_key: 'k4',
          created_at: '2026-12-09T11:00:00.000Z',
        },
      ];

      const repo = notificationService.notificationRepository;
      jest.spyOn(repo, 'findPaginatedByPartnerId').mockImplementation(async (pid, { limit = 20, offset = 0, isRead } = {}) => {
        let filtered = store.filter((r) => r.partner_id === pid);
        if (isRead === true) filtered = filtered.filter((r) => r.read_at !== null);
        if (isRead === false) filtered = filtered.filter((r) => r.read_at === null);
        filtered.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        return { rows: filtered.slice(offset, offset + limit), total: filtered.length };
      });
      jest.spyOn(repo, 'getUnreadCountByPartnerId').mockImplementation(async (pid) => (
        store.filter((r) => r.partner_id === pid && r.read_at === null).length
      ));
      jest.spyOn(repo, 'markAsReadByIdAndPartnerId').mockImplementation(async (id, pid) => {
        const hit = store.find((r) => r.id === id && r.partner_id === pid);
        if (!hit) return null;
        hit.read_at = hit.read_at || '2026-12-09T12:00:00.000Z';
        return hit;
      });

      // Partner 2 cannot see Partner 1's notifications
      const p2List = await request(app)
        .get('/api/v1/partner/notifications')
        .set('Authorization', 'Bearer partner-2-token')
        .expect(200);
      expect(p2List.body.data.items.map((i) => i.id)).toEqual(['88888888-8888-4888-a888-888888888801']);

      // Partner 2 cannot mark Partner 1's notification read (BOLA -> 404)
      await request(app)
        .patch('/api/v1/partner/notifications/77777777-7777-4777-a777-777777777703/read')
        .set('Authorization', 'Bearer partner-2-token')
        .expect(404);

      // Partner 1 page 1 & page 2 pagination sorted newest-first
      const p1Page1 = await request(app)
        .get('/api/v1/partner/notifications?page=1&limit=2')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(p1Page1.body.data.items.map((i) => i.title)).toEqual(['Newest Cancellation', 'Confirmed Booking']);
      expect(p1Page1.body.data.pagination.hasNextPage).toBe(true);

      const p1Page2 = await request(app)
        .get('/api/v1/partner/notifications?page=2&limit=2')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(p1Page2.body.data.items.map((i) => i.title)).toEqual(['Oldest Booking']);
      expect(p1Page2.body.data.pagination.hasNextPage).toBe(false);

      // Unread filter & mark read updates unread count
      const p1Unread = await request(app)
        .get('/api/v1/partner/notifications?isRead=false')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(p1Unread.body.data.items).toHaveLength(2);

      await request(app)
        .patch('/api/v1/partner/notifications/77777777-7777-4777-a777-777777777703/read')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);

      const countRes = await request(app)
        .get('/api/v1/partner/notifications/unread-count')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(countRes.body.data.unreadCount).toBe(1);

      // Read All updates only Partner 1's remaining unread rows; Unread becomes empty while All keeps records as read
      jest.spyOn(repo, 'markAllAsReadByPartnerId').mockImplementation(async (pid) => {
        let updated = 0;
        for (const row of store) {
          if (row.partner_id === pid && row.read_at === null) {
            row.read_at = '2026-12-09T12:15:00.000Z';
            updated++;
          }
        }
        return updated;
      });

      const readAllRes = await request(app)
        .patch('/api/v1/partner/notifications/read-all')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(readAllRes.body.data.updatedCount).toBe(1);

      const p1UnreadAfter = await request(app)
        .get('/api/v1/partner/notifications?isRead=false')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(p1UnreadAfter.body.data.items).toHaveLength(0);

      const p1AllAfter = await request(app)
        .get('/api/v1/partner/notifications')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(p1AllAfter.body.data.items).toHaveLength(3);
      expect(p1AllAfter.body.data.items.every((i) => i.isRead === true && Boolean(i.readAt))).toBe(true);

      const p1UnreadCountAfter = await request(app)
        .get('/api/v1/partner/notifications/unread-count')
        .set('Authorization', 'Bearer partner-1-token')
        .expect(200);
      expect(p1UnreadCountAfter.body.data.unreadCount).toBe(0);

      // Partner 2's unread row was untouched by Partner 1 Read All
      const p2UnreadAfter = await request(app)
        .get('/api/v1/partner/notifications?isRead=false')
        .set('Authorization', 'Bearer partner-2-token')
        .expect(200);
      expect(p2UnreadAfter.body.data.items).toHaveLength(1);
    });
  });
});
