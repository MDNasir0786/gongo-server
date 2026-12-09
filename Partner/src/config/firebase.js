'use strict';

const fs = require('fs');
const env = require('./env');
const logger = require('./logger');

const DEFAULT_FIREBASE_SERVICE_ACCOUNT_PATH = '/etc/secrets/firebase-service-account.json';
const REQUIRED_SERVICE_ACCOUNT_FIELDS = ['project_id', 'client_email', 'private_key'];

let firebaseApp = null;
let firebaseMessaging = null;
let mockFirebaseMessaging = null;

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
      logger.warn('Firebase service account secret file not found; Partner FCM unavailable', {
        path: secretFilePath,
        code: 'FIREBASE_SECRET_FILE_MISSING',
      });
    } else {
      logger.error('Failed to read Firebase service account secret file for Partner FCM', {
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
    logger.error('Invalid JSON in Firebase service account secret file; Partner FCM unavailable', {
      path: secretFilePath,
      code: 'FIREBASE_SECRET_INVALID_JSON',
    });
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.error('Firebase service account JSON must be an object; Partner FCM unavailable', {
      path: secretFilePath,
      code: 'FIREBASE_SECRET_INVALID_FORMAT',
    });
    return null;
  }

  const missingFields = REQUIRED_SERVICE_ACCOUNT_FIELDS.filter(
    (field) => typeof parsed[field] !== 'string' || parsed[field].trim() === '',
  );

  if (missingFields.length > 0) {
    logger.error('Firebase service account JSON missing required fields; Partner FCM unavailable', {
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
 * Returns the Firebase Admin Messaging singleton, reusing any already-initialized default app
 * inside the unified backend process or initializing from the Render Secret File when needed.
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
  if (env.NODE_ENV === 'test') {
    return null;
  }

  try {
    // eslint-disable-next-line global-require
    const { initializeApp, cert, getApps, getApp } = require('firebase-admin/app');
    // eslint-disable-next-line global-require
    const { getMessaging } = require('firebase-admin/messaging');

    const existingApps = getApps();
    if (existingApps.length > 0) {
      firebaseApp = getApp();
      const existingProjectId = firebaseApp?.options?.projectId
        || firebaseApp?.options?.credential?.projectId
        || null;
      const configuredProjectId = typeof env.FIREBASE_PROJECT_ID === 'string'
        ? env.FIREBASE_PROJECT_ID.trim() : '';

      if (configuredProjectId && existingProjectId && existingProjectId !== configuredProjectId) {
        logger.error('Existing Firebase App project ID mismatches FIREBASE_PROJECT_ID', {
          configuredProjectId,
          existingProjectId,
          code: 'FIREBASE_PROJECT_ID_MISMATCH',
        });
        return null;
      }

      firebaseMessaging = getMessaging(firebaseApp);
      return firebaseMessaging;
    }

    const secretFilePath = (
      typeof env.FIREBASE_SERVICE_ACCOUNT_PATH === 'string' && env.FIREBASE_SERVICE_ACCOUNT_PATH.trim()
    ) || DEFAULT_FIREBASE_SERVICE_ACCOUNT_PATH;

    const credentials = loadAndValidateServiceAccount(secretFilePath);
    if (!credentials) {
      return null;
    }

    firebaseApp = initializeApp({
      credential: cert({
        projectId: credentials.projectId,
        clientEmail: credentials.clientEmail,
        privateKey: credentials.privateKey,
      }),
    });

    firebaseMessaging = getMessaging(firebaseApp);
    logger.info('Partner Firebase Admin SDK (FCM) initialized successfully', {
      projectId: credentials.projectId,
    });
    return firebaseMessaging;
  } catch (err) {
    const safeMessage = typeof err.message === 'string' && !err.message.includes('PRIVATE KEY')
      ? err.message
      : 'Firebase initialization error';

    logger.error('Failed to initialize Firebase Admin SDK for Partner FCM', {
      name: err.name,
      code: err.code || 'FIREBASE_INIT_ERROR',
      message: safeMessage,
    });
    return null;
  }
}

function setMockFirebaseMessaging(mockMessaging) {
  mockFirebaseMessaging = mockMessaging;
}

function resetFirebaseMessagingForTests() {
  firebaseApp = null;
  firebaseMessaging = null;
  mockFirebaseMessaging = null;
}

module.exports = {
  get firebaseApp() {
    return firebaseApp;
  },
  getFirebaseMessaging,
  setMockFirebaseMessaging,
  resetFirebaseMessagingForTests,
};
