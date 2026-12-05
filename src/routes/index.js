'use strict';

const express = require('express');
const customerRoutes = require('./customer.routes');
const partnerRoutes = require('./partner.routes');
const adminRoutes = require('./admin.routes');
const { checkReadiness } = require('../lifecycle');

const { customerApp } = customerRoutes;
const { partnerApp } = partnerRoutes;
const { adminApp } = adminRoutes;

const router = express.Router();

// Helper to forward transparently without path truncation
const forwardTo = (app) => (req, res, next) => {
  req.url = req.originalUrl;
  app(req, res, next);
};

// ── 1. Canonical Sub-Application Namespaces (/api/v1/customer, /api/v1/partner, /api/v1/admin) ──
router.use('/api/v1/customer', customerRoutes);
router.use('/api/v1/partner', partnerRoutes);
router.use('/api/v1/admin', adminRoutes);

// ── 2. Top-Level Health Probes ───────────────────────────────────────────────
router.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'gongo-unified-backend',
    timestamp: new Date().toISOString(),
    services: {
      customer: 'mounted',
      partner: 'mounted',
      admin: 'mounted',
    },
  });
});

router.get('/health/live', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'gongo-api' });
});

// Readiness: 503 unless every sub-app's database and Redis respond.
router.get('/health/ready', async (_req, res) => {
  const { ready, checks } = await checkReadiness();
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    service: 'gongo-unified-backend',
    timestamp: new Date().toISOString(),
    checks,
  });
});

// ── 3. Gateway Compatibility Aliases for Legacy Clients ───────────────────────

// A. Legacy URL prefixes (/customer/api/v1, /customer, /partner/api/v1, /partner, /admin/api/v1, /admin)
router.use(['/customer/api/v1', '/customer'], customerRoutes);
router.use(['/partner/api/v1', '/partner'], partnerRoutes);
router.use(['/admin/api/v1', '/admin'], adminRoutes);

// B. Standalone Admin Gateway Aliases (/api/admin, /api/v1/public)
router.use('/api/admin', forwardTo(adminApp));
router.use('/api/v1/public', forwardTo(adminApp));

// C. Standalone Partner Gateway Aliases (/api/v1/storage, /api/auth/otp, /api/v1/auth/otp)
router.use('/api/v1/storage', forwardTo(partnerApp));
router.use(['/api/auth/otp', '/api/v1/auth/otp'], forwardTo(partnerApp));

// C. Authentication Dispatcher (/api/v1/auth, /api/auth)
// Routes to Partner or Customer based on path segments and client authentication tokens.
// Partner-exclusive endpoints: partner, check-phone, register, session, otp, consents, dev-login.
// Customer-exclusive endpoints: customer, send-otp, verify-otp, refresh.
// Shared endpoints (me, logout): inspect token to route accurately to Partner or Customer.
const PARTNER_ONLY_AUTH_SEGMENTS = new Set([
  'partner', 'check-phone', 'register', 'session', 'otp', 'consents', 'dev-login',
]);

function isPartnerAuth(req) {
  const firstSegment = req.path.split('/').filter(Boolean)[0] || '';
  if (PARTNER_ONLY_AUTH_SEGMENTS.has(firstSegment)) {
    return true;
  }
  if (firstSegment === 'me' || firstSegment === 'logout') {
    const authHeader = req.headers.authorization || '';
    if (authHeader.includes('dev-partner-token') || req.headers['x-partner-auth'] || req.headers['x-client'] === 'partner') {
      return true;
    }
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (token) {
      if (token.startsWith('partner-') || token.startsWith('mock-partner')) {
        return true;
      }
      try {
        const parts = token.split('.');
        if (parts.length === 3) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          if (payload.iss && payload.iss.includes('supabase')) return true;
          if (payload.role === 'PARTNER' || payload.role === 'partner') return true;
          if (payload.firebase || (payload.iss && payload.iss.includes('securetoken.google.com'))) return false;
          if (payload.role === 'CUSTOMER' || payload.role === 'customer') return false;
        }
      } catch (_) {
        // Ignore JSON parse errors for non-JWT tokens
      }
    }
    return false; // Route to Customer
  }
  return false;
}

router.use(['/api/v1/auth', '/api/auth'], (req, res, next) => {
  if (isPartnerAuth(req)) {
    forwardTo(partnerApp)(req, res, next);
  } else {
    forwardTo(customerApp)(req, res, next);
  }
});

// D. Customer Gateway Aliases (/api/v1/customers, /api/v1/bookings, /api/v1/vehicles, etc.)
router.use(['/api/v1/customers', '/customers'], forwardTo(customerApp));
router.use('/api/v1/bookings', forwardTo(customerApp));
router.use('/api/v1/vehicles', forwardTo(customerApp));
router.use('/api/v1/pricing', forwardTo(customerApp));
router.use('/api/v1/coupons', forwardTo(customerApp));
router.use('/api/v1/payments', forwardTo(customerApp));
router.use(['/api/v1/platform-fee', '/customer/platform-fee'], forwardTo(customerApp));
router.use('/api/v1/banners', forwardTo(customerApp));
router.use('/api/v1/offers', forwardTo(customerApp));
router.use(['/api/v1/aadhaar', '/aadhaar'], forwardTo(customerApp));

module.exports = router;
