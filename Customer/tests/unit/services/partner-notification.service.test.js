'use strict';

const logger = require('../../../src/config/logger');
const { PartnerNotificationDispatcher } = require('../../../src/services/partner-notification.service');
const partnerNotificationService = require('../../../src/services/partner-notification.service');
const notificationService = require('../../../src/services/notification.service');
const { PaymentService } = require('../../../src/services/payment.service');
const { CancellationService } = require('../../../src/services/cancellation.service');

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

  it('skips Firebase send cleanly when Partner has zero active tokens', async () => {
    const mockPool = {
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM partner_device_tokens')) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
    };
    const mockProvider = { sendMulticast: jest.fn() };
    const dispatcher = new PartnerNotificationDispatcher(mockPool, mockProvider);

    const res = await dispatcher.dispatchPushOnly({
      partnerId: 'partner-no-device',
      notificationId: 'pn-3',
      type: 'BOOKING_CONFIRMED',
      title: 'New Booking Confirmed',
      body: 'Booking confirmed',
    });

    expect(res.skipped).toBe(true);
    expect(mockProvider.sendMulticast).not.toHaveBeenCalled();
  });

  it('_applyPaymentSuccess resolves partnerId without invalid v.category_id/v.vehicle_name columns and dispatches BOOKING_CONFIRMED to Partner', async () => {
    const custSpy = jest.spyOn(notificationService, 'sendNotification').mockResolvedValue({});
    const partnerSpy = jest.spyOn(partnerNotificationService, 'notifyPartner').mockResolvedValue({
      created: { id: 'pn-99' },
      pushResult: { successCount: 1, failureCount: 0 },
    });

    const mockPaymentRepo = {
      updateStatus: jest.fn().mockResolvedValue({}),
    };
    const svc = new PaymentService(mockPaymentRepo, {});
    const executedSql = [];
    const mockClient = {
      query: jest.fn(async (sql) => {
        executedSql.push(sql);
        if (sql.includes('SELECT status FROM bookings')) {
          return { rows: [{ status: 'payment_pending' }] };
        }
        if (sql.includes('CONCAT_WS')) {
          return {
            rows: [{
              id: 'bk-live-1',
              booking_reference: 'BK-KHJVJ4',
              booking_number: 'BK-KHJVJ4',
              partner_id: 'partner-live-1',
              subtotal: '3.00',
              rental_amount: null,
              total_amount: '3.00',
              created_at: new Date(),
              vehicle_id: 'veh-1',
              vehicle_name: 'Mahindra Thar',
              category_id: 'cat-1',
            }],
          };
        }
        return { rows: [] };
      }),
    };

    try {
      await svc._applyPaymentSuccess(mockClient, {
        id: 'pay-live-1',
        booking_id: 'bk-live-1',
        customer_id: 'cust-live-1',
        amount: '32.50',
        currency: 'INR',
        payment_type: 'BOOKING_ADVANCE',
        order_reference: 'ORD-TEST1',
      }, {
        providerOrderId: 'order_123',
        providerPaymentId: 'pay_123',
        paymentMethod: 'upi',
      });

      const metaQuery = executedSql.find((s) => s.includes('CONCAT_WS'));
      expect(metaQuery).toBeDefined();
      expect(metaQuery).not.toContain('v.category_id');
      expect(metaQuery).not.toContain('v.vehicle_name');
      expect(executedSql.some((s) => s.includes('SAVEPOINT sp_partner_notif'))).toBe(true);
      expect(partnerSpy).toHaveBeenCalledWith(expect.objectContaining({
        partnerId: 'partner-live-1',
        type: 'BOOKING_CONFIRMED',
        eventKey: 'BOOKING_CONFIRMED:booking:bk-live-1:partner-live-1',
        client: mockClient,
        correlationId: 'order_123',
        payload: expect.objectContaining({
          bookingReference: 'BK-KHJVJ4',
          vehicleName: 'Mahindra Thar',
        }),
      }));
    } finally {
      custSpy.mockRestore();
      partnerSpy.mockRestore();
    }
  });

  it('cancellationService.cancelBooking notifies Partner for paid bookings and skips on unpaid PAYMENT_DECLINED', async () => {
    const partnerSpy = jest.spyOn(partnerNotificationService, 'notifyPartner').mockResolvedValue({
      created: { id: 'pn-cancel-1' },
      pushResult: { successCount: 1, failureCount: 0 },
    });

    const createClient = (bookingRow) => ({
      query: jest.fn(async (sql) => {
        if (sql.includes('FOR UPDATE')) return { rows: [bookingRow] };
        if (sql.includes('SELECT id, refund_number')) return { rows: [{ id: 'ref-1', refund_number: 'REF-1', status: 'requested' }] };
        return { rows: [] };
      }),
      release: jest.fn(),
    });

    try {
      const paidClient = createClient({
        id: 'bk-paid-1',
        customer_id: 'cust-1',
        partner_id: 'partner-cancel-1',
        resolved_partner_id: 'partner-cancel-1',
        vehicle_id: 'veh-1',
        status: 'payment_completed',
        payment_status: 'PAID',
        booking_reference: 'BK-PAID01',
        start_at: new Date(Date.now() + 86400000).toISOString(),
        subtotal: '500.00',
        total_amount: '500.00',
        vehicle_category: 'CAR',
      });
      const svcPaid = new CancellationService({
        pool: { connect: async () => paidClient },
        bookingRepository: { findByIdAndCustomerId: async () => ({ id: 'bk-paid-1' }) },
        paymentRepository: { findLatestByBookingId: async () => ({ status: 'paid', amount: 500, id: 'p-1' }) },
        notificationService: { sendNotification: jest.fn().mockResolvedValue({}) },
      });

      await svcPaid.cancelBooking('cust-1', 'bk-paid-1', { reason: 'Change of plans', upiId: 'user@okaxis' });
      expect(partnerSpy).toHaveBeenCalledWith(expect.objectContaining({
        partnerId: 'partner-cancel-1',
        type: 'BOOKING_CANCELLED',
        eventKey: 'BOOKING_CANCELLED:booking:bk-paid-1:partner-cancel-1',
      }));

      partnerSpy.mockClear();
      const unpaidClient = createClient({
        id: 'bk-unpaid-1',
        customer_id: 'cust-1',
        partner_id: 'partner-cancel-1',
        resolved_partner_id: 'partner-cancel-1',
        vehicle_id: 'veh-1',
        status: 'payment_pending',
        payment_status: 'PENDING',
        booking_reference: 'BK-UNPAID1',
        start_at: new Date(Date.now() + 86400000).toISOString(),
        subtotal: '500.00',
        total_amount: '500.00',
        vehicle_category: 'CAR',
      });
      const svcUnpaid = new CancellationService({
        pool: { connect: async () => unpaidClient },
        bookingRepository: { findByIdAndCustomerId: async () => ({ id: 'bk-unpaid-1' }) },
        paymentRepository: { findLatestByBookingId: async () => null },
        notificationService: { sendNotification: jest.fn().mockResolvedValue({}) },
      });

      await svcUnpaid.declinePayment('cust-1', 'bk-unpaid-1');
      expect(partnerSpy).not.toHaveBeenCalled();
    } finally {
      partnerSpy.mockRestore();
    }
  });

  it('persists partner_notifications even when FCM fails and remains idempotent across payment retries', async () => {
    const insertedEvents = new Set();
    const persistedRows = [];
    const mockPool = {
      query: jest.fn(async (sql, params) => {
        if (sql.includes('INSERT INTO partner_notifications')) {
          const key = `${params[0]}::${params[5]}`;
          if (insertedEvents.has(key)) {
            return { rows: [] };
          }
          insertedEvents.add(key);
          const row = {
            id: `pn-${persistedRows.length + 1}`,
            partner_id: params[0],
            type: params[1],
            title: params[2],
            body: params[3],
            payload: JSON.parse(params[4]),
            event_key: params[5],
          };
          persistedRows.push(row);
          return { rows: [row] };
        }
        if (sql.includes('FROM partner_device_tokens')) {
          return { rows: [] }; // Zero FCM tokens / permission denied / offline FCM
        }
        return { rows: [] };
      }),
    };
    const brokenProvider = {
      sendMulticast: jest.fn().mockRejectedValue(new Error('Firebase disabled')),
    };
    const dispatcher = new PartnerNotificationDispatcher(mockPool, brokenProvider);

    const first = await dispatcher.notifyPartner({
      partnerId: 'partner-inapp-1',
      type: 'BOOKING_CONFIRMED',
      title: 'New Booking Confirmed',
      body: 'Booking BK-INAPP-1 confirmed',
      payload: { bookingId: 'bk-inapp-1', bookingReference: 'BK-INAPP-1' },
      eventKey: 'BOOKING_CONFIRMED:booking:bk-inapp-1:partner-inapp-1',
    });
    const retry = await dispatcher.notifyPartner({
      partnerId: 'partner-inapp-1',
      type: 'BOOKING_CONFIRMED',
      title: 'New Booking Confirmed',
      body: 'Booking BK-INAPP-1 confirmed',
      payload: { bookingId: 'bk-inapp-1', bookingReference: 'BK-INAPP-1' },
      eventKey: 'BOOKING_CONFIRMED:booking:bk-inapp-1:partner-inapp-1',
    });

    expect(first.created).toEqual(expect.objectContaining({ id: 'pn-1', partner_id: 'partner-inapp-1' }));
    expect(first.pushResult.skipped).toBe(true);
    expect(retry.created).toBeNull();
    expect(persistedRows).toHaveLength(1);
  });

  it('logs DB/schema errors visibly with correlationId and never notifies Partner on failed payment', async () => {
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const partnerSpy = jest.spyOn(partnerNotificationService, 'notifyPartner').mockResolvedValue({});
    const custSpy = jest.spyOn(notificationService, 'sendNotification').mockResolvedValue({});

    try {
      const dbErr = new Error('column "bogus" of relation "partner_notifications" does not exist');
      dbErr.code = '42703';
      const failingClient = {
        query: jest.fn().mockRejectedValue(dbErr),
      };
      const dispatcher = new PartnerNotificationDispatcher({ query: jest.fn() }, { sendMulticast: jest.fn() });
      const res = await dispatcher.notifyPartner({
        partnerId: 'partner-err-1',
        type: 'BOOKING_CONFIRMED',
        title: 'New Booking Confirmed',
        body: 'Test',
        eventKey: 'ev-err-1',
        client: failingClient,
        correlationId: 'corr-db-err-1',
      });

      expect(res.created).toBeNull();
      expect(res.error).toContain('does not exist');
      expect(errSpy).toHaveBeenCalledWith(
        'Failed to persist/dispatch Partner notification',
        expect.objectContaining({
          correlationId: 'corr-db-err-1',
          partnerId: 'partner-err-1',
          code: '42703',
        }),
      );

      const mockPaymentRepo = { updateStatus: jest.fn().mockResolvedValue({}) };
      const svc = new PaymentService(mockPaymentRepo, {});
      const mockClient = {
        query: jest.fn(async (sql) => {
          if (sql.includes('UPDATE bookings')) {
            return { rows: [{ id: 'bk-fail-1', status: 'cancelled' }] };
          }
          return { rows: [] };
        }),
      };
      await svc._applyPaymentFailure(mockClient, {
        id: 'pay-fail-1',
        booking_id: 'bk-fail-1',
        customer_id: 'cust-1',
        amount: '100',
        payment_type: 'BOOKING_ADVANCE',
      }, { failureReason: 'CARD_DECLINED' });

      expect(partnerSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
      partnerSpy.mockRestore();
      custSpy.mockRestore();
    }
  });
});
