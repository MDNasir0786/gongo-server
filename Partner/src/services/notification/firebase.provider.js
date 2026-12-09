'use strict';

const { getFirebaseMessaging } = require('../../config/firebase');
const logger = require('../../config/logger');
const {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_SOUNDS,
  ANDROID_NOTIFICATION_ICON,
  ANDROID_NOTIFICATION_COLOR,
} = require('../../constants/notification');

const INVALID_TOKEN_ERROR_CODES = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
  'messaging/invalid-argument',
]);

const DISALLOWED_DATA_KEYS = new Set([
  'password',
  'otp',
  'token',
  'secret',
  'credentials',
  'privatekey',
  'authorization',
]);

class PartnerFirebaseNotificationProvider {
  constructor() {
    this.mockDelegate = null;
  }

  setMockDelegate(delegate) {
    this.mockDelegate = delegate;
  }

  /**
   * Normalizes FCM data payload strictly to string key/value pairs and removes sensitive fields.
   *
   * @param {object} [data={}]
   * @returns {Record<string, string>}
   */
  static formatPayloadData(data = {}) {
    if (!data || typeof data !== 'object') {
      return {};
    }

    const sanitized = {};
    Object.entries(data).forEach(([key, value]) => {
      if (!DISALLOWED_DATA_KEYS.has(key.toLowerCase()) && value !== undefined && value !== null) {
        sanitized[key] = typeof value === 'object' ? JSON.stringify(value) : String(value);
      }
    });
    return sanitized;
  }

  /**
   * Sends a multicast FCM notification to one Partner's active Android/iOS device tokens.
   *
   * @param {object} params
   * @param {string[]} params.tokens
   * @param {string} params.title
   * @param {string} params.body
   * @param {object} [params.data]
   * @param {string} [params.sound]
   * @param {string} [params.channelId]
   * @returns {Promise<{
   *   successCount: number, failureCount: number, invalidTokens: string[], errorCodes?: string[], reason?: string
   * }>}
   */
  async sendMulticast({
    tokens,
    title,
    body,
    data = {},
    sound = NOTIFICATION_SOUNDS.DEFAULT,
    channelId = NOTIFICATION_CHANNELS.DEFAULT,
  }) {
    if (!Array.isArray(tokens) || tokens.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }

    if (this.mockDelegate && typeof this.mockDelegate.sendMulticast === 'function') {
      return this.mockDelegate.sendMulticast({ tokens, title, body, data, sound, channelId });
    }

    const messaging = getFirebaseMessaging();
    if (!messaging) {
      logger.warn('Partner FCM messaging client not initialized; skipping push notification dispatch', {
        tokenCount: tokens.length,
        channelId,
      });
      return {
        successCount: 0,
        failureCount: tokens.length,
        invalidTokens: [],
        reason: 'FCM_NOT_INITIALIZED',
      };
    }

    const androidNotification = {
      channelId: channelId || NOTIFICATION_CHANNELS.DEFAULT,
      icon: ANDROID_NOTIFICATION_ICON,
      color: ANDROID_NOTIFICATION_COLOR,
    };

    if (sound && sound !== NOTIFICATION_SOUNDS.NONE) {
      androidNotification.sound = sound;
    }

    const message = {
      tokens,
      notification: {
        title,
        body,
      },
      data: PartnerFirebaseNotificationProvider.formatPayloadData(data),
      android: {
        priority: 'high',
        notification: androidNotification,
      },
    };

    if (sound && sound !== NOTIFICATION_SOUNDS.NONE) {
      message.apns = {
        payload: {
          aps: {
            sound: sound.endsWith('.wav') ? sound : `${sound}.wav`,
          },
        },
      };
    }

    try {
      const response = await messaging.sendEachForMulticast(message);
      const invalidTokens = [];
      const errorCodesSet = new Set();

      if (Array.isArray(response.responses)) {
        response.responses.forEach((res, idx) => {
          if (!res.success && res.error) {
            const errCode = res.error.code || 'FCM_UNKNOWN_ERROR';
            errorCodesSet.add(errCode);
            if (INVALID_TOKEN_ERROR_CODES.has(errCode) || errCode.includes('registration-token')) {
              invalidTokens.push(tokens[idx]);
            }
          }
        });
      }

      const errorCodes = [...errorCodesSet];

      if (response.failureCount > 0) {
        logger.warn('Partner FCM multicast delivery had failures', {
          successCount: response.successCount,
          failureCount: response.failureCount,
          invalidCount: invalidTokens.length,
          errorCodes,
          channelId,
        });
      } else {
        logger.info('Partner FCM multicast delivery succeeded', {
          successCount: response.successCount,
          failureCount: response.failureCount,
          channelId,
        });
      }

      const result = {
        successCount: response.successCount,
        failureCount: response.failureCount,
        invalidTokens,
      };

      if (errorCodes.length > 0) {
        result.errorCodes = errorCodes;
        if (response.successCount === 0) {
          [result.reason] = errorCodes;
        }
      }

      return result;
    } catch (err) {
      logger.error('Partner FCM sendEachForMulticast failed with error', {
        error: err.message,
        code: err.code || 'FCM_SEND_ERROR',
        tokenCount: tokens.length,
        channelId,
      });

      return {
        successCount: 0,
        failureCount: tokens.length,
        invalidTokens: [],
        reason: err.message,
      };
    }
  }
}

module.exports = new PartnerFirebaseNotificationProvider();
