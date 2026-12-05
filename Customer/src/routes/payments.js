'use strict';

const express = require('express');
const paymentController = require('../controllers/payment.controller');
const { validateWebhook, validateRazorpayWebhook, validateInitiatePayment } = require('../validators/payment.validator');

const router = express.Router();

const authenticate = require('../middleware/auth.middleware');
const { requireRole } = require('../middleware/role.middleware');

/**
 * @route   POST /api/v1/payments/create-order
 * @desc    Unified payment order creation endpoint dispatching to Cashfree or Razorpay.
 * @access  Customer
 */
router.post(
  '/create-order',
  authenticate,
  requireRole('customer'),
  validateInitiatePayment,
  (req, res, next) => paymentController.createUnifiedOrder(req, res, next),
);

/**
 * @route   POST /api/v1/payments/cashfree/create-order
 * @desc    Direct Cashfree order creation endpoint for authenticated customer.
 * @access  Customer
 */
router.post(
  '/cashfree/create-order',
  authenticate,
  requireRole('customer'),
  (req, res, next) => paymentController.createCashfreeOrder(req, res, next),
);

/**
 * @route   GET /api/v1/payments/cashfree/:orderId/status
 * @desc    Direct Cashfree payment status query endpoint for authenticated customer.
 * @access  Customer
 */
router.get(
  '/cashfree/:orderId/status',
  authenticate,
  requireRole('customer'),
  (req, res, next) => paymentController.getCashfreeOrderStatus(req, res, next),
);

/**
 * @route   GET /api/v1/payments/cashfree/return
 * @desc    Cashfree browser return URL endpoint.
 *          Verifies authoritative payment status and redirects/presents result to customer app.
 * @access  Public (Cashfree browser redirect)
 */
router.get(
  ['/cashfree/return', '/return'],
  (req, res, next) => paymentController.handlePaymentReturn(req, res, next),
);

/**
 * @route   POST /api/v1/payments/webhook/cashfree
 * @desc    Cashfree payment gateway webhook callback.
 *          Authenticates via HMAC signature (NOT customer bearer token).
 * @access  Public (Cashfree Server)
 */
router.post(
  ['/webhook/cashfree', '/webhook', '/cashfree/webhook'],
  validateWebhook,
  (req, res, next) => paymentController.handleCashfreeWebhook(req, res, next),
);

/**
 * @route   GET /api/v1/payments/return
 * @route   POST /api/v1/payments/return
 * @desc    Cashfree payment return handler.
 *          Receives browser/webview redirect after checkout, verifies status authoritatively with Cashfree,
 *          updates database transactionally, and renders a bridge page that deep-links back to the GONGO mobile app.
 * @access  Public (Browser redirect from Cashfree PG)
 */
router.get('/return', (req, res, next) => paymentController.handlePaymentReturn(req, res, next));
router.post('/return', (req, res, next) => paymentController.handlePaymentReturn(req, res, next));

/**
 * @route   POST /api/v1/payments/test/simulate-webhook
 * @desc    Simulate verified Cashfree webhook in Sandbox test mode.
 * @access  Sandbox / Development only
 */
router.post(
  '/test/simulate-webhook',
  authenticate,
  requireRole('customer'),
  (req, res, next) => paymentController.simulateTestWebhook(req, res, next),
);

/**
 * @route   POST /api/v1/payments/dev-bypass
 * @desc    Bypass payment in development mode and mark booking as CONFIRMED / PAID.
 * @access  Customer
 */
router.post(
  '/dev-bypass',
  authenticate,
  requireRole('customer'),
  (req, res, next) => paymentController.devBypassPayment(req, res, next),
);

// ── Razorpay Standard Checkout Routes ──────────────────────────

/**
 * @route   POST /api/v1/payments/razorpay/create-order
 * @desc    Create a Razorpay order for an authenticated customer's booking.
 * @access  Customer
 */
router.post(
  '/razorpay/create-order',
  authenticate,
  requireRole('customer'),
  validateInitiatePayment,
  (req, res, next) => paymentController.createRazorpayOrder(req, res, next),
);

/**
 * @route   POST /api/v1/payments/razorpay/verify
 * @desc    Verify Razorpay Standard Checkout payment signature server-side.
 * @access  Customer
 */
router.post(
  '/razorpay/verify',
  authenticate,
  requireRole('customer'),
  (req, res, next) => paymentController.verifyRazorpayPayment(req, res, next),
);

/**
 * @route   GET /api/v1/payments/razorpay/checkout/:orderId
 * @desc    Hosted Razorpay Standard Checkout page for mobile/web redirect flow.
 * @access  Public (uses public key_id and order_id only; verification requires HMAC signature)
 */
router.get(
  '/razorpay/checkout/:orderId',
  (req, res, next) => paymentController.renderRazorpayCheckoutPage(req, res, next),
);

/**
 * @route   POST /api/v1/payments/razorpay/checkout-complete
 * @desc    Receives Razorpay Checkout callback, verifies HMAC-SHA256 signature server-side,
 *          and redirects back to the GONGO mobile app.
 * @access  Public (HMAC signature verified server-side)
 */
router.post(
  '/razorpay/checkout-complete',
  (req, res, next) => paymentController.completeRazorpayHostedCheckout(req, res, next),
);

/**
 * @route   POST /api/v1/payments/webhook/razorpay
 * @desc    Razorpay payment gateway webhook callback (`X-Razorpay-Signature` verified).
 * @access  Public (Razorpay Server)
 */
router.post(
  ['/webhook/razorpay', '/razorpay/webhook'],
  validateRazorpayWebhook,
  (req, res, next) => paymentController.handleRazorpayWebhook(req, res, next),
);

module.exports = router;

