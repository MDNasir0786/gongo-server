'use strict';

const { PartnerNotificationDispatcher } = require('../../../src/services/partner-notification.service');

describe('Customer -> Partner Notification Dispatcher Unit Tests', () => {
  it('persists partner_notifications row and sends FCM to partner_device_tokens only', async () => {
    const queries = [];
    const mockPool = {
      query: jest.fn(async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('INSERT INTO partner_notifications')) {
          return {
            rows: [{
              id: 'pn-uuid-1',
              partner_id: 'partner-1',
              type: 'BOOKING_CONFIRMED',
              title: 'New Booking Confirmed',
              body: 'Booking BK-1 is confirmed',
            }],
          };
        }
        if (sql.includes('FROM partner_device_tokens')) {
          return { rows: [{ token: 'partner-fcm-1' }, { token: 'partner-fcm-dead' }] };
        }
        if (sql.includes('UPDATE partner_device_tokens')) {
          return { rowCount: 1 };
        }
        return { rows: [] };
      }),
    };
    const mockProvider = {
      sendMulticast: jest.fn().mockResolvedValue({
        successCount: 1,
        failureCount: 1,
        invalidTokens: ['partner-fcm-dead'],
      }),
    };

    const dispatcher = new PartnerNotificationDispatcher(mockPool, mockProvider);
    const res = await dispatcher.notifyPartner({
      partnerId: 'partner-1',
      type: 'BOOKING_CONFIRMED',
      title: 'New Booking Confirmed',
      body: 'Booking BK-1 is confirmed',
      payload: { bookingId: 'bk-1', vehicleName: 'Honda Activa' },
      eventKey: 'BOOKING_CONFIRMED:booking:bk-1:partner-1',
    });

    expect(res.created.id).toBe('pn-uuid-1');
    expect(mockProvider.sendMulticast).toHaveBeenCalledWith(expect.objectContaining({
      tokens: ['partner-fcm-1', 'partner-fcm-dead'],
      channelId: 'gongo_notifications_v1',
      sound: 'gongo_notification',
    }));
    expect(queries.some((q) => q.sql.includes('user_devices'))).toBe(false);
    expect(queries.some((q) => q.sql.includes('UPDATE partner_device_tokens'))).toBe(true);
  });

  it('skips duplicate FCM push when ON CONFLICT DO NOTHING suppresses duplicate eventKey', async () => {
    const mockPool = {
      query: jest.fn().mockResolvedValue({ rows: [] }),
    };
    const mockProvider = {
      sendMulticast: jest.fn(),
    };

    const dispatcher = new PartnerNotificationDispatcher(mockPool, mockProvider);
    const res = await dispatcher.notifyPartner({
      partnerId: 'partner-1',
      type: 'BOOKING_CANCELLED',
      title: 'Booking Cancelled by Customer',
      body: 'Customer cancelled booking BK-1.',
      eventKey: 'BOOKING_CANCELLED:booking:bk-1:partner-1',
    });

    expect(res.created).toBeNull();
    expect(mockProvider.sendMulticast).not.toHaveBeenCalled();
  });

  it('never throws if Firebase send rejects (preserves booking/payment integrity)', async () => {
    const mockPool = {
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM partner_device_tokens')) {
          return { rows: [{ token: 'partner-fcm-1' }] };
        }
        return { rows: [] };
      }),
    };
    const mockProvider = {
      sendMulticast: jest.fn().mockRejectedValue(new Error('FCM network unavailable')),
    };

    const dispatcher = new PartnerNotificationDispatcher(mockPool, mockProvider);
    const result = await dispatcher.dispatchPushOnly({
      partnerId: 'partner-1',
      notificationId: 'pn-2',
      type: 'BOOKING_CREATED',
      title: 'New Booking Received',
      body: 'Booking received',
      eventKey: 'BOOKING_CREATED:booking:bk-2:partner-1',
    });

    expect(result.error).toBe('FCM network unavailable');
  });
});
