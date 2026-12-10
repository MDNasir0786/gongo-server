'use strict';

const { pool } = require('../config/database');
const firebaseNotificationProvider = require('./notification/providers/firebase.provider');
const logger = require('../config/logger');

const PARTNER_NOTIFICATION_CHANNEL = 'gongo_notifications_v1';
const PARTNER_NOTIFICATION_SOUND = 'gongo_notification';

/**
 * Persists an idempotent Partner notification (into partner_notifications) and dispatches
 * an FCM push notification to active Partner device tokens in partner_device_tokens.
 *
 * Push failures are logged and swallowed so Customer booking/payment transactions never fail.
 */
class PartnerNotificationDispatcher {
  constructor(dbPool = pool, provider = firebaseNotificationProvider) {
    this.pool = dbPool;
    this.provider = provider;
  }

  /**
   * Sends FCM push to all active tokens registered by a Partner in partner_device_tokens.
   *
   * @param {object} params
   * @param {string} params.partnerId
   * @param {string} [params.notificationId]
   * @param {string} params.type
   * @param {string} params.title
   * @param {string} params.body
   * @param {object} [params.payload]
   * @param {string} [params.eventKey]
   * @returns {Promise<object>}
   */
  async dispatchPushOnly({
    partnerId,
    notificationId = '',
    type,
    title,
    body,
    payload = {},
    eventKey = '',
  }) {
    if (!partnerId) {
      return { successCount: 0, failureCount: 0, skipped: true };
    }

    try {
      const tokenRes = await this.pool.query(
        `SELECT token
         FROM partner_device_tokens
         WHERE partner_id = $1 AND is_active = true
         ORDER BY updated_at DESC`,
        [partnerId],
      );

      const tokens = (tokenRes?.rows || []).map((r) => r.token).filter(Boolean);
      if (tokens.length === 0) {
        logger.info('No active Partner device tokens found; skipping Partner FCM dispatch', {
          partnerId,
          notificationId: notificationId || null,
          type,
        });
        return { successCount: 0, failureCount: 0, skipped: true };
      }

      const data = {
        ...(payload && typeof payload === 'object' ? payload : {}),
        notificationId: notificationId || '',
        type: type || 'GENERAL',
        eventKey: eventKey || '',
      };

      const pushResult = await this.provider.sendMulticast({
        tokens,
        title,
        body,
        data,
        sound: PARTNER_NOTIFICATION_SOUND,
        channelId: PARTNER_NOTIFICATION_CHANNEL,
      });

      logger.info('Partner FCM dispatch attempt completed', {
        partnerId,
        notificationId: notificationId || null,
        type,
        tokenCount: tokens.length,
        successCount: pushResult?.successCount || 0,
        failureCount: pushResult?.failureCount || 0,
        errorCodes: pushResult?.errorCodes || [],
        reason: pushResult?.reason || null,
      });

      if (Array.isArray(pushResult?.invalidTokens) && pushResult.invalidTokens.length > 0) {
        try {
          await this.pool.query(
            `UPDATE partner_device_tokens
             SET is_active = false, updated_at = CURRENT_TIMESTAMP
             WHERE token = ANY($1::text[]) AND is_active = true`,
            [pushResult.invalidTokens],
          );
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
      logger.warn('Partner FCM push dispatch failed (non-blocking)', {
        partnerId,
        notificationId: notificationId || null,
        type,
        error: err.message,
      });
      return { successCount: 0, failureCount: 0, error: err.message };
    }
  }

  /**
   * Atomically creates an idempotent partner_notifications row and dispatches an FCM push
   * only when a new row was created.
   *
   * @param {object} params
   * @returns {Promise<{ created: object|null, pushResult: object|null }>}
   */
  async notifyPartner({
    partnerId,
    type,
    title,
    body,
    payload = {},
    eventKey = null,
    client = null,
    correlationId = null,
  }) {
    if (!partnerId) {
      return { created: null, pushResult: null };
    }

    const dbExecutor = client && typeof client.query === 'function' ? client : this.pool;

    try {
      const insertSql = `
        INSERT INTO partner_notifications (
          partner_id, type, title, body, payload, event_key
        ) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (partner_id, event_key) DO NOTHING
        RETURNING *;
      `;
      const res = await dbExecutor.query(insertSql, [
        partnerId,
        type,
        title,
        body,
        JSON.stringify(payload || {}),
        eventKey,
      ]);

      const created = res?.rows?.[0] || null;
      if (!created) {
        logger.info('Partner notification skipped as duplicate eventKey', {
          correlationId: correlationId || null,
          partnerId,
          type,
          eventKey,
        });
        return { created: null, pushResult: null };
      }

      logger.info('Partner notification record persisted; triggering FCM dispatch', {
        correlationId: correlationId || null,
        partnerId,
        notificationId: created.id,
        type,
        eventKey,
      });

      const pushResult = await this.dispatchPushOnly({
        partnerId,
        notificationId: created.id,
        type,
        title,
        body,
        payload,
        eventKey,
      });

      return { created, pushResult };
    } catch (err) {
      logger.error('Failed to persist/dispatch Partner notification', {
        correlationId: correlationId || null,
        partnerId,
        type,
        eventKey,
        code: err.code || null,
        error: err.message,
      });
      return { created: null, pushResult: null, error: err.message };
    }
  }
}

module.exports = new PartnerNotificationDispatcher();
module.exports.PartnerNotificationDispatcher = PartnerNotificationDispatcher;
