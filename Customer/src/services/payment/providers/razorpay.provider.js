'use strict';

const crypto = require('crypto');
const Razorpay = require('razorpay');
const PaymentProvider = require('./payment.provider');
const env = require('../../../config/env');
const logger = require('../../../config/logger');
const { ServiceUnavailableError, BadRequestError, UnauthorizedError } = require('../../../errors');
const { PAYMENT_ERROR_CODES } = require('../../../constants/payment');

const MIN_RAZORPAY_AMOUNT_PAISE = 100;

/**
 * RazorpayProvider — Production implementation of Razorpay Standard Checkout API.
 *
 * Extends the shared PaymentProvider abstraction alongside CashfreeProvider.
 * Handles order creation (amount in integer paise >= 100), payment signature verification
 * (HMAC-SHA256 + timingSafeEqual), webhook signature verification, order/payment status
 * reconciliation, and supports a mockDelegate for deterministic offline tests.
 */
class RazorpayProvider extends PaymentProvider {
  constructor(options = {}) {
    super();
    this.keyId = options.keyId || env.RAZORPAY_KEY_ID;
    this.keySecret = options.keySecret || env.RAZORPAY_KEY_SECRET;
    this.webhookSecret = options.webhookSecret !== undefined
      ? options.webhookSecret
      : (env.RAZORPAY_WEBHOOK_SECRET || '');
    this.mockDelegate = null;
    this._client = null;
  }

  get envMode() {
    return String(this.keyId || '').startsWith('rzp_live_') ? 'PRODUCTION' : 'TEST';
  }

  setMockDelegate(delegate) {
    this.mockDelegate = delegate;
  }

  _getClient() {
    if (!this.keyId || !this.keySecret) {
      throw new ServiceUnavailableError(
        'Razorpay credentials are not configured',
        PAYMENT_ERROR_CODES.PAYMENT_PROVIDER_UNAVAILABLE,
      );
    }
    if (!this._client) {
      this._client = new Razorpay({
        key_id: this.keyId,
        key_secret: this.keySecret,
      });
    }
    return this._client;
  }

  /**
   * Timing-safe hex HMAC-SHA256 comparison.
   *
   * @param {string} expectedHex
   * @param {string} receivedHex
   * @returns {boolean}
   */
  static _timingSafeHexCompare(expectedHex, receivedHex) {
    if (!expectedHex || !receivedHex || typeof expectedHex !== 'string' || typeof receivedHex !== 'string') {
      return false;
    }
    const cleanReceived = receivedHex.trim().toLowerCase();
    const cleanExpected = expectedHex.trim().toLowerCase();
    const expectedBuf = Buffer.from(cleanExpected, 'utf8');
    const receivedBuf = Buffer.from(cleanReceived, 'utf8');
    if (expectedBuf.length !== receivedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, receivedBuf);
  }

  /**
   * Create an order on Razorpay.
   * Enforces minimum 100 paise (INR 1.00).
   *
   * @param {object} params
   * @param {string} params.orderId - Internal receipt reference
   * @param {number} params.orderAmount - Amount in INR (rupees)
   * @param {string} [params.orderCurrency='INR']
   * @param {object} [params.customerDetails]
   * @param {string} [params.orderNote]
   * @returns {Promise<object>}
   */
  async createOrder({
    orderId,
    orderAmount,
    orderCurrency = 'INR',
    customerDetails = {},
    orderNote = '',
  }) {
    const numericAmount = Number(orderAmount);
    const amountInPaise = Math.round(numericAmount * 100);

    if (!Number.isFinite(amountInPaise) || amountInPaise < MIN_RAZORPAY_AMOUNT_PAISE) {
      throw new BadRequestError(
        'Razorpay order amount must be at least 100 paise (INR 1.00)',
        PAYMENT_ERROR_CODES.PAYMENT_AMOUNT_TOO_LOW,
      );
    }

    const currency = String(orderCurrency || 'INR').toUpperCase();
    const receipt = String(orderId || '').slice(0, 40);

    if (this.mockDelegate && typeof this.mockDelegate.createOrder === 'function') {
      return this.mockDelegate.createOrder({
        orderId: receipt,
        orderAmount: numericAmount,
        amountInPaise,
        orderCurrency: currency,
        customerDetails,
        orderNote,
      });
    }

    try {
      const client = this._getClient();
      const order = await client.orders.create({
        amount: amountInPaise,
        currency,
        receipt,
        notes: {
          gongoReceipt: receipt,
          customerId: customerDetails?.id ? String(customerDetails.id) : '',
          note: String(orderNote || '').slice(0, 250),
        },
      });

      return {
        providerOrderId: order.id,
        receipt: order.receipt || receipt,
        amountInPaise: Number(order.amount || amountInPaise),
        orderCurrency: order.currency || currency,
        orderStatus: order.status === 'paid' ? 'PAID' : 'ACTIVE',
        paymentSessionId: null,
        keyId: this.keyId,
      };
    } catch (err) {
      if (err instanceof BadRequestError || err instanceof ServiceUnavailableError || err instanceof UnauthorizedError) {
        throw err;
      }
      const errMsg = err?.error?.description || err?.message || 'Razorpay order creation failed';
      logger.error('[RAZORPAY] Order creation failed', {
        receipt,
        statusCode: err?.statusCode || null,
        errorCode: err?.error?.code || null,
        message: errMsg,
      });
      if (err?.statusCode === 401) {
        throw new UnauthorizedError(
          `Razorpay authentication failed: ${errMsg}`,
          PAYMENT_ERROR_CODES.PAYMENT_PROVIDER_UNAVAILABLE,
        );
      }
      throw new ServiceUnavailableError(
        `Razorpay order creation failed: ${errMsg}`,
        PAYMENT_ERROR_CODES.PAYMENT_ORDER_CREATION_FAILED,
      );
    }
  }

  /**
   * Verifies Razorpay Standard Checkout payment signature:
   * HMAC-SHA256(keySecret, `${razorpayOrderId}|${razorpayPaymentId}`).
   *
   * @param {object} params
   * @param {string} params.razorpayOrderId
   * @param {string} params.razorpayPaymentId
   * @param {string} params.razorpaySignature
   * @returns {boolean}
   */
  verifyPaymentSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
    if (this.mockDelegate && typeof this.mockDelegate.verifyPaymentSignature === 'function') {
      return this.mockDelegate.verifyPaymentSignature({
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
      });
    }

    if (!this.keySecret || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return false;
    }

    const expected = crypto
      .createHmac('sha256', this.keySecret)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest('hex');

    return RazorpayProvider._timingSafeHexCompare(expected, razorpaySignature);
  }

  /**
   * Verifies incoming Razorpay webhook signature (`X-Razorpay-Signature`)
   * using HMAC-SHA256 over the raw request body.
   *
   * @param {object} headers
   * @param {string} rawBody
   * @returns {boolean}
   */
  verifyWebhookSignature(headers = {}, rawBody = '') {
    if (this.mockDelegate && typeof this.mockDelegate.verifyWebhookSignature === 'function') {
      return this.mockDelegate.verifyWebhookSignature(headers, rawBody);
    }

    const secret = this.webhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET || '';
    if (!secret || !rawBody || typeof rawBody !== 'string') {
      return false;
    }

    const normalizedHeaders = {};
    Object.keys(headers || {}).forEach((k) => {
      normalizedHeaders[k.toLowerCase()] = headers[k];
    });

    const signature = normalizedHeaders['x-razorpay-signature'];
    if (!signature) {
      return false;
    }

    const expected = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    return RazorpayProvider._timingSafeHexCompare(expected, signature);
  }

  /**
   * Fetches order & payment status from Razorpay for delayed confirmation / reconciliation.
   *
   * @param {string} providerOrderId
   * @returns {Promise<object>}
   */
  async getOrderStatus(providerOrderId) {
    if (this.mockDelegate && typeof this.mockDelegate.getOrderStatus === 'function') {
      return this.mockDelegate.getOrderStatus(providerOrderId);
    }

    try {
      const client = this._getClient();
      const [order, paymentsRes] = await Promise.all([
        client.orders.fetch(providerOrderId),
        client.orders.fetchPayments(providerOrderId),
      ]);

      const items = Array.isArray(paymentsRes?.items) ? paymentsRes.items : [];
      const capturedPayment = items.find((p) => p.status === 'captured');
      const authorizedPayment = items.find((p) => p.status === 'authorized');
      const failedPayment = items.find((p) => p.status === 'failed');

      if (capturedPayment || order?.status === 'paid') {
        const pay = capturedPayment || items[0] || {};
        return {
          providerOrderId,
          providerPaymentId: pay.id || null,
          orderStatus: 'PAID',
          paymentAmount: pay.amount ? Number(pay.amount) / 100 : (order?.amount ? Number(order.amount) / 100 : undefined),
          paymentCurrency: (pay.currency || order?.currency || 'INR').toUpperCase(),
          paymentMethod: pay.method || 'RAZORPAY',
        };
      }

      if (authorizedPayment) {
        return {
          providerOrderId,
          providerPaymentId: authorizedPayment.id || null,
          orderStatus: 'PENDING',
          paymentAmount: authorizedPayment.amount ? Number(authorizedPayment.amount) / 100 : undefined,
          paymentCurrency: (authorizedPayment.currency || 'INR').toUpperCase(),
          paymentMethod: authorizedPayment.method || 'RAZORPAY',
        };
      }

      if (failedPayment && items.every((p) => p.status === 'failed')) {
        return {
          providerOrderId,
          providerPaymentId: failedPayment.id || null,
          orderStatus: 'FAILED',
          failureReason: failedPayment.error_description || failedPayment.error_reason || 'Payment failed',
        };
      }

      return {
        providerOrderId,
        orderStatus: 'ACTIVE',
      };
    } catch (err) {
      logger.warn('[RAZORPAY] Failed to fetch order status', {
        providerOrderId,
        error: err?.error?.description || err?.message,
      });
      throw new ServiceUnavailableError(
        'Unable to verify Razorpay order status',
        PAYMENT_ERROR_CODES.PAYMENT_PROVIDER_UNAVAILABLE,
      );
    }
  }

  /**
   * Fetches a single Razorpay payment by ID for server-side reconciliation.
   *
   * @param {string} razorpayPaymentId
   * @returns {Promise<object>}
   */
  async fetchPayment(razorpayPaymentId) {
    if (this.mockDelegate && typeof this.mockDelegate.fetchPayment === 'function') {
      return this.mockDelegate.fetchPayment(razorpayPaymentId);
    }
    const client = this._getClient();
    return client.payments.fetch(razorpayPaymentId);
  }
}

module.exports = new RazorpayProvider();
module.exports.RazorpayProvider = RazorpayProvider;
module.exports.MIN_RAZORPAY_AMOUNT_PAISE = MIN_RAZORPAY_AMOUNT_PAISE;
