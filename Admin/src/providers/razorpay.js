'use strict';

const env = require('../config/env');
const logger = require('../config/logger');
const { BadRequestError, ServiceUnavailableError } = require('../errors');

/**
 * Razorpay Admin Provider — Handles Razorpay Refunds for Admin Portal.
 *
 * Uses Razorpay REST API (`POST /v1/payments/{payment_id}/refund`) with Basic auth
 * using `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` (kept strictly server-side).
 */
class AdminRazorpayProvider {
  constructor(options = {}) {
    this.keyId = options.keyId || env.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || '';
    this.keySecret = options.keySecret || env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || '';
    this.baseUrl = 'https://api.razorpay.com/v1';
    this.mockDelegate = null;
  }

  setMockDelegate(delegate) {
    this.mockDelegate = delegate;
  }

  async createRefund({
    paymentId,
    refundAmount,
    refundId,
    refundNote = 'Admin initiated refund',
  }) {
    if (!paymentId) {
      throw new BadRequestError('Razorpay payment ID (provider_payment_id) is required for refund');
    }

    const amountInPaise = Math.round(Number(refundAmount) * 100);
    if (!Number.isFinite(amountInPaise) || amountInPaise < 100) {
      throw new BadRequestError('Razorpay refund amount must be at least 100 paise (INR 1.00)');
    }

    if (this.mockDelegate && typeof this.mockDelegate.createRefund === 'function') {
      return this.mockDelegate.createRefund({
        paymentId,
        refundAmount,
        amountInPaise,
        refundId,
        refundNote,
      });
    }

    if (!this.keyId || !this.keySecret) {
      throw new ServiceUnavailableError('Razorpay credentials are not configured on Admin server');
    }

    const authHeader = `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`;
    const response = await fetch(`${this.baseUrl}/payments/${encodeURIComponent(paymentId)}/refund`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountInPaise,
        speed: 'normal',
        receipt: String(refundId || '').slice(0, 40),
        notes: {
          reason: String(refundNote || '').slice(0, 250),
        },
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = data?.error?.description || `Razorpay refund failed (${response.status})`;
      logger.error('[ADMIN_RAZORPAY] Refund API error', {
        paymentId,
        status: response.status,
        message: msg,
      });
      throw new ServiceUnavailableError(msg);
    }

    return {
      providerRefundId: data.id,
      refundStatus: data.status || 'processed',
      amount: data.amount ? Number(data.amount) / 100 : Number(refundAmount),
    };
  }
}

module.exports = new AdminRazorpayProvider();
module.exports.AdminRazorpayProvider = AdminRazorpayProvider;
