'use strict';

const NotificationRepository = require('../repositories/notification.repository');
const firebaseNotificationProvider = require('./notification/firebase.provider');
const logger = require('../config/logger');
const { NotFoundError } = require('../errors');
const { ERROR_CODES } = require('../constants/errors');
const {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_SOUNDS,
} = require('../constants/notification');

class NotificationService {
  constructor(
    notificationRepo = new NotificationRepository(),
    provider = firebaseNotificationProvider,
  ) {
    this.notificationRepository = notificationRepo;
    this.provider = provider;
  }

  /**
   * Retrieves paginated notifications for partner.
   *
   * @param {string} partnerId
   * @param {object} options
   * @returns {Promise<object>}
   */
  async getNotifications(partnerId, options = {}) {
    const { rows, total } = await this.notificationRepository.findPaginatedByPartnerId(
      partnerId,
      options,
    );

    const items = rows.map((row) => ({
      id: row.id,
      partnerId: row.partner_id,
      type: row.type,
      title: row.title,
      body: row.body,
      message: row.body,
      unread: row.read_at === null,
      payload: row.payload || {},
      readAt: row.read_at,
      isRead: row.read_at !== null,
      eventKey: row.event_key,
      createdAt: row.created_at,
    }));

    const page = options.page || 1;
    const limit = options.limit || 20;
    const totalPages = Math.ceil(total / limit) || 1;

    return {
      items,
      pagination: {
        page,
        limit,
        totalItems: total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * Retrieves count of unread notifications for partner.
   *
   * @param {string} partnerId
   * @returns {Promise<{ unreadCount: number }>}
   */
  async getUnreadCount(partnerId) {
    const unreadCount = await this.notificationRepository.getUnreadCountByPartnerId(partnerId);
    return { unreadCount };
  }

  /**
   * Marks single notification as read (with BOLA check).
   *
   * @param {string} partnerId
   * @param {string} notificationId
   * @returns {Promise<object>}
   */
  async markAsRead(partnerId, notificationId) {
    const updated = await this.notificationRepository.markAsReadByIdAndPartnerId(
      notificationId,
      partnerId,
    );

    if (!updated) {
      throw new NotFoundError(
        'Notification not found or unauthorized',
        ERROR_CODES.NOT_FOUND,
      );
    }

    return {
      id: updated.id,
      partnerId: updated.partner_id,
      type: updated.type,
      title: updated.title,
      body: updated.body,
      payload: updated.payload || {},
      readAt: updated.read_at,
      isRead: true,
      createdAt: updated.created_at,
    };
  }

  /**
   * Marks all notifications as read for partner.
   *
   * @param {string} partnerId
   * @returns {Promise<{ updatedCount: number }>}
   */
  async markAllAsRead(partnerId) {
    const updatedCount = await this.notificationRepository.markAllAsReadByPartnerId(partnerId);
    return { updatedCount };
  }

  /**
   * Registers/updates partner FCM device token for push notifications.
   *
   * @param {string} partnerId
   * @param {object} payload
   * @param {string} payload.token
   * @param {string} [payload.platform='android']
   * @returns {Promise<object>}
   */
  async registerDeviceToken(partnerId, payload) {
    const { token, platform = 'android' } = payload;
    const record = await this.notificationRepository.upsertDeviceToken(
      partnerId,
      token,
      platform,
    );
    logger.info('Partner FCM device token registered', {
      partnerId,
      deviceRecordId: record.id,
      platform: record.platform,
      tokenLength: String(token || '').trim().length,
      isActive: record.is_active,
    });
    return {
      id: record.id,
      partnerId: record.partner_id,
      platform: record.platform,
      isActive: record.is_active,
      updatedAt: record.updated_at,
    };
  }

  /**
   * Removes partner FCM device token on logout.
   *
   * @param {string} partnerId
   * @param {object} payload
   * @param {string} payload.token
   * @returns {Promise<{ removed: boolean }>}
   */
  async removeDeviceToken(partnerId, payload) {
    const { token } = payload;
    const removed = await this.notificationRepository.removeDeviceToken(partnerId, token);
    logger.info('Partner FCM device token removal processed', {
      partnerId,
      removed: Boolean(removed),
    });
    return { removed };
  }

  /**
   * Resolves Android notification channel & sound based on notification type.
   *
   * @param {string} type
   * @returns {{ channelId: string, sound: string }}
   */
  static resolvePushDeliveryConfig(type) {
    const upperType = String(type || '').toUpperCase();
    if (upperType.startsWith('SUPPORT')) {
      return {
        channelId: NOTIFICATION_CHANNELS.SUPPORT,
        sound: NOTIFICATION_SOUNDS.NONE,
      };
    }

    return {
      channelId: NOTIFICATION_CHANNELS.DEFAULT,
      sound: NOTIFICATION_SOUNDS.DEFAULT,
    };
  }

  /**
   * Dispatches an FCM push notification to all active devices of a partner
   * for a persisted notification record. Never throws so business operations are preserved.
   *
   * @param {object} notification
   * @param {object} [options={}]
   * @returns {Promise<object>}
   */
  async sendPushForNotification(notification, options = {}) {
    if (!notification || (!notification.partner_id && !notification.partnerId)) {
      return { successCount: 0, failureCount: 0, skipped: true };
    }

    const partnerId = notification.partner_id || notification.partnerId;
    const type = notification.type || 'GENERAL';
    const title = notification.title || 'GONGO Partner Update';
    const body = notification.body || '';
    const payload = notification.payload || {};

    try {
      const tokens = await this.notificationRepository.findActiveDeviceTokensByPartnerId(partnerId);
      if (!Array.isArray(tokens) || tokens.length === 0) {
        logger.info('No active Partner FCM device tokens found; skipping push dispatch', {
          partnerId,
          notificationId: notification.id || null,
          type,
        });
        return { successCount: 0, failureCount: 0, skipped: true };
      }

      const defaultDelivery = NotificationService.resolvePushDeliveryConfig(type);
      const channelId = options.channelId || defaultDelivery.channelId;
      const sound = options.sound !== undefined ? options.sound : defaultDelivery.sound;

      const data = {
        ...(typeof payload === 'object' && payload ? payload : {}),
        notificationId: notification.id || '',
        type,
        eventKey: notification.event_key || notification.eventKey || '',
      };

      const pushResult = await this.provider.sendMulticast({
        tokens,
        title,
        body,
        data,
        sound,
        channelId,
      });

      logger.info('Partner notification FCM send completed', {
        partnerId,
        notificationId: notification.id || null,
        type,
        tokenCount: tokens.length,
        successCount: pushResult?.successCount || 0,
        failureCount: pushResult?.failureCount || 0,
        errorCodes: pushResult?.errorCodes || [],
        reason: pushResult?.reason || null,
      });

      if (Array.isArray(pushResult?.invalidTokens) && pushResult.invalidTokens.length > 0) {
        try {
          await this.notificationRepository.deactivateDeviceTokens(pushResult.invalidTokens);
          logger.info('Deactivated invalid Partner FCM device tokens', {
            partnerId,
            deactivatedCount: pushResult.invalidTokens.length,
          });
        } catch (cleanupErr) {
          logger.warn('Failed to deactivate invalid Partner FCM tokens', {
            partnerId,
            error: cleanupErr.message,
          });
        }
      }

      return pushResult;
    } catch (err) {
      logger.error('Unexpected error during Partner FCM push dispatch', {
        partnerId,
        notificationId: notification.id || null,
        type,
        error: err.message,
      });
      return { successCount: 0, failureCount: 0, error: err.message };
    }
  }

  /**
   * Helper to persist an in-app notification idempotently and dispatch FCM push when newly created.
   *
   * @param {object} params
   * @param {import('pg').PoolClient} [client=null]
   * @param {object} [options={}]
   * @returns {Promise<object|null>}
   */
  async dispatchNotification(params, client = null, options = {}) {
    const created = await this.notificationRepository.createNotification(params, client);

    // If ON CONFLICT DO NOTHING suppressed a duplicate eventKey, skip duplicate FCM push.
    if (!created) {
      return null;
    }

    // Defer push if inside an uncommitted transaction and caller requested deferred dispatch.
    if (options.sendPush !== false && !client) {
      await this.sendPushForNotification(created, options);
    }

    return created;
  }
}

module.exports = new NotificationService();
