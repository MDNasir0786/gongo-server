'use strict';

const fs = require('fs');
const env = require('./env');
const logger = require('./logger');

const DEFAULT_FIREBASE_SERVICE_ACCOUNT_PATH = '/etc/secrets/firebase-service-account.json';
const REQUIRED_SERVICE_ACCOUNT_FIELDS = ['project_id', 'client_email', 'private_key'];

let firebaseApp = null;
let firebaseMessaging = null;
let mockFirebaseMessaging = null;
let mockFirebaseAuth = null;

/**
 * Reads, parses, and validates the Firebase service-account JSON secret file.
 * Never logs private keys or raw credential JSON.
 *
 * @param {string} secretFilePath
 * @returns {{ projectId: string, clientEmail: string, privateKey: string }|null}
 */
function loadAndValidateServiceAccount(secretFilePath) {
  let rawJson;
  try {
    rawJson = fs.readFileSync(secretFilePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      logger.warn('Firebase service account secret file not found; Firebase Cloud Messaging unavailable', {
        path: secretFilePath,
        code: 'FIREBASE_SECRET_FILE_MISSING',
      });
    } else {
      logger.error('Failed to read Firebase service account secret file', {
        path: secretFilePath,
        code: err.code || 'FIREBASE_SECRET_READ_ERROR',
      });
    }
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (_err) {
    logger.error('Invalid JSON in Firebase service account secret file; Firebase Cloud Messaging unavailable', {
      path: secretFilePath,
      code: 'FIREBASE_SECRET_INVALID_JSON',
    });
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.error('Firebase service account JSON must be an object; Firebase Cloud Messaging unavailable', {
      path: secretFilePath,
      code: 'FIREBASE_SECRET_INVALID_FORMAT',
    });
    return null;
  }

  const missingFields = REQUIRED_SERVICE_ACCOUNT_FIELDS.filter(
    (field) => typeof parsed[field] !== 'string' || parsed[field].trim() === '',
  );

  if (missingFields.length > 0) {
    logger.error('Firebase service account JSON missing required fields; Firebase Cloud Messaging unavailable', {
      path: secretFilePath,
      missingFields,
      code: 'FIREBASE_SECRET_MISSING_FIELDS',
    });
    return null;
  }

  const projectId = parsed.project_id.trim();
  const clientEmail = parsed.client_email.trim();
  const privateKey = parsed.private_key.replace(/\\n/g, '\n');

  const configuredProjectId = typeof env.FIREBASE_PROJECT_ID === 'string'
    ? env.FIREBASE_PROJECT_ID.trim()
    : '';

  if (configuredProjectId && projectId !== configuredProjectId) {
    logger.error('Firebase project ID mismatch between FIREBASE_PROJECT_ID and service account secret file', {
      configuredProjectId,
      serviceAccountProjectId: projectId,
      code: 'FIREBASE_PROJECT_ID_MISMATCH',
    });
    return null;
  }

  return {
    projectId,
    clientEmail,
    privateKey,
  };
}

/**
 * Initializes and returns the Firebase Cloud Messaging (FCM) client singleton.
 *
 * Isolated solely for FCM push notifications — NOT executed during application startup.
 * Firebase Admin is only loaded on-demand when FCM functionality is actually requested.
 *
 * In test environment, returns null (or mock if injected via setMockFirebaseMessaging).
 * If the secret file is missing or invalid, logs a warning/error and safely returns null
 * so notification services can handle FCM_NOT_INITIALIZED gracefully.
 *
 * @returns {import('firebase-admin/messaging').Messaging|null}
 */
function getFirebaseMessaging() {
  if (mockFirebaseMessaging) {
    return mockFirebaseMessaging;
  }
  if (firebaseMessaging) {
    return firebaseMessaging;
  }

  // Hermetic test environment isolation
  if (env.NODE_ENV === 'test') {
    return null;
  }

  const secretFilePath = (
    typeof env.FIREBASE_SERVICE_ACCOUNT_PATH === 'string' && env.FIREBASE_SERVICE_ACCOUNT_PATH.trim()
  ) || DEFAULT_FIREBASE_SERVICE_ACCOUNT_PATH;

  const credentials = loadAndValidateServiceAccount(secretFilePath);
  if (!credentials) {
    return null;
  }

  try {
    // eslint-disable-next-line global-require
    const { initializeApp, cert, getApps, getApp } = require('firebase-admin/app');
    // eslint-disable-next-line global-require
    const { getMessaging } = require('firebase-admin/messaging');

    if (getApps().length > 0) {
      firebaseApp = getApp();
    } else {
      firebaseApp = initializeApp({
        credential: cert({
          projectId: credentials.projectId,
          clientEmail: credentials.clientEmail,
          privateKey: credentials.privateKey,
        }),
      });
    }

    firebaseMessaging = getMessaging(firebaseApp);
    logger.info('Firebase Admin SDK (FCM) initialized successfully', {
      projectId: credentials.projectId,
    });
    return firebaseMessaging;
  } catch (err) {
    const safeMessage = typeof err.message === 'string' && !err.message.includes('PRIVATE KEY')
      ? err.message
      : 'Firebase initialization error';

    logger.error('Failed to initialize Firebase Admin SDK for FCM', {
      name: err.name,
      code: err.code || 'FIREBASE_INIT_ERROR',
      message: safeMessage,
    });
    return null;
  }
}

/**
 * Allows injecting a mock Firebase Messaging instance for tests.
 * @param {object|null} mockMessaging
 */
function setMockFirebaseMessaging(mockMessaging) {
  mockFirebaseMessaging = mockMessaging;
}

/**
 * Legacy Firebase Auth getter.
 * Firebase Auth is REMOVED from production/dev; Supabase Auth is the identity provider.
 * Returns mock auth in test environments if injected via setMockFirebaseAuth.
 *
 * @returns {object|null}
 */
function getFirebaseAuth() {
  return mockFirebaseAuth;
}

/**
 * Injects a mock Firebase Auth instance for testing, and syncs it with Supabase provider mock.
 * @param {object|null} mockAuth
 */
function setMockFirebaseAuth(mockAuth) {
  mockFirebaseAuth = mockAuth;
  try {
    // Synchronize mock with Supabase provider for backward compatibility in tests
    // eslint-disable-next-line global-require
    const supabaseProvider = require('../providers/supabase');
    if (typeof supabaseProvider.setMockSupabaseAuth === 'function') {
      supabaseProvider.setMockSupabaseAuth(mockAuth);
    }
  } catch (_) {
    // Ignore in case of circular require during test bootstrap
  }
}

module.exports = {
  get firebaseApp() {
    return firebaseApp;
  },
  getFirebaseAuth,
  setMockFirebaseAuth,
  getFirebaseMessaging,
  setMockFirebaseMessaging,
};
