'use strict';

/* eslint-disable global-require */

const SECRET_FILE_PATH = '/etc/secrets/firebase-service-account.json';

describe('Firebase Secret File Configuration & Initialization', () => {
  const originalEnv = process.env;

  const validServiceAccount = {
    type: 'service_account',
    project_id: 'gongo-prod-123',
    private_key_id: 'key-id-123',
    private_key: '-----BEGIN PRIVATE KEY-----\\nTEST_PRIVATE_KEY_BODY\\n-----END PRIVATE KEY-----\\n',
    client_email: 'firebase-adminsdk@gongo-prod-123.iam.gserviceaccount.com',
  };

  function setupFirebaseModule({
    nodeEnv = 'production',
    firebaseProjectId = '',
    firebaseServiceAccountPath,
    readFileSyncImpl,
    existingApps = [],
    certImpl,
    initializeAppImpl,
    getAppImpl,
    getMessagingImpl,
  } = {}) {
    jest.resetModules();

    const mockLogger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };

    const mockFs = {
      readFileSync: jest.fn(readFileSyncImpl || (() => JSON.stringify(validServiceAccount))),
    };

    const mockMessagingInstance = { sendEachForMulticast: jest.fn() };
    const mockAppInstance = { name: '[DEFAULT]' };

    const mockCert = jest.fn(certImpl || ((creds) => ({ creds })));
    const mockInitializeApp = jest.fn(initializeAppImpl || (() => mockAppInstance));
    const mockGetApps = jest.fn(() => existingApps);
    const mockGetApp = jest.fn(getAppImpl || (() => mockAppInstance));
    const mockGetMessaging = jest.fn(getMessagingImpl || (() => mockMessagingInstance));

    const envMock = {
      NODE_ENV: nodeEnv,
      FIREBASE_PROJECT_ID: firebaseProjectId,
      FIREBASE_SERVICE_ACCOUNT_PATH: firebaseServiceAccountPath,
    };

    jest.doMock('fs', () => mockFs);
    jest.doMock('../../../src/config/env', () => envMock);
    jest.doMock('../../../src/config/logger', () => mockLogger);
    jest.doMock('firebase-admin/app', () => ({
      initializeApp: mockInitializeApp,
      cert: mockCert,
      getApps: mockGetApps,
      getApp: mockGetApp,
    }));
    jest.doMock('firebase-admin/messaging', () => ({
      getMessaging: mockGetMessaging,
    }));

    const firebaseConfig = require('../../../src/config/firebase');

    return {
      firebaseConfig,
      mockFs,
      mockLogger,
      mockCert,
      mockInitializeApp,
      mockGetApps,
      mockGetApp,
      mockGetMessaging,
      mockMessagingInstance,
      mockAppInstance,
    };
  }

  function assertNoSecretsLogged(mockLogger) {
    const allLogCalls = [
      ...mockLogger.info.mock.calls,
      ...mockLogger.warn.mock.calls,
      ...mockLogger.error.mock.calls,
    ];
    const serialized = JSON.stringify(allLogCalls);
    expect(serialized).not.toContain('TEST_PRIVATE_KEY_BODY');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
    expect(serialized).not.toContain(validServiceAccount.private_key);
    expect(serialized).not.toContain('private_key_id');
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
    jest.dontMock('fs');
    jest.dontMock('../../../src/config/env');
    jest.dontMock('../../../src/config/logger');
    jest.dontMock('firebase-admin/app');
    jest.dontMock('firebase-admin/messaging');
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('initializes Firebase Admin SDK from /etc/secrets/firebase-service-account.json when valid', () => {
    const {
      firebaseConfig,
      mockFs,
      mockLogger,
      mockCert,
      mockInitializeApp,
      mockGetMessaging,
      mockMessagingInstance,
      mockAppInstance,
    } = setupFirebaseModule({
      firebaseProjectId: '',
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBe(mockMessagingInstance);
    expect(firebaseConfig.firebaseApp).toBe(mockAppInstance);
    expect(mockFs.readFileSync).toHaveBeenCalledWith(SECRET_FILE_PATH, 'utf8');
    expect(mockCert).toHaveBeenCalledWith({
      projectId: 'gongo-prod-123',
      clientEmail: 'firebase-adminsdk@gongo-prod-123.iam.gserviceaccount.com',
      privateKey: '-----BEGIN PRIVATE KEY-----\nTEST_PRIVATE_KEY_BODY\n-----END PRIVATE KEY-----\n',
    });
    expect(mockInitializeApp).toHaveBeenCalledTimes(1);
    expect(mockGetMessaging).toHaveBeenCalledWith(mockAppInstance);

    // Subsequent calls return cached singleton without re-reading the file
    const secondCall = firebaseConfig.getFirebaseMessaging();
    expect(secondCall).toBe(mockMessagingInstance);
    expect(mockFs.readFileSync).toHaveBeenCalledTimes(1);
    assertNoSecretsLogged(mockLogger);
  });

  it('succeeds when FIREBASE_PROJECT_ID matches service-account project_id', () => {
    const {
      firebaseConfig,
      mockInitializeApp,
      mockMessagingInstance,
      mockLogger,
    } = setupFirebaseModule({
      firebaseProjectId: 'gongo-prod-123',
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBe(mockMessagingInstance);
    expect(mockInitializeApp).toHaveBeenCalledTimes(1);
    assertNoSecretsLogged(mockLogger);
  });

  it('reuses existing Firebase App if already initialized', () => {
    const existingApp = { name: '[DEFAULT]', existing: true };
    const {
      firebaseConfig,
      mockInitializeApp,
      mockGetApp,
      mockGetMessaging,
      mockMessagingInstance,
    } = setupFirebaseModule({
      existingApps: [existingApp],
      getAppImpl: () => existingApp,
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBe(mockMessagingInstance);
    expect(mockInitializeApp).not.toHaveBeenCalled();
    expect(mockGetApp).toHaveBeenCalledTimes(1);
    expect(mockGetMessaging).toHaveBeenCalledWith(existingApp);
  });

  it('returns null and logs warning when secret file is missing', () => {
    const enoentError = new Error('ENOENT: no such file or directory');
    enoentError.code = 'ENOENT';

    const {
      firebaseConfig,
      mockLogger,
      mockInitializeApp,
    } = setupFirebaseModule({
      readFileSyncImpl: () => {
        throw enoentError;
      },
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBeNull();
    expect(mockInitializeApp).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('not found'),
      expect.objectContaining({
        path: SECRET_FILE_PATH,
        code: 'FIREBASE_SECRET_FILE_MISSING',
      }),
    );
    assertNoSecretsLogged(mockLogger);
  });

  it('returns null and logs error without raw JSON when secret file contains invalid JSON', () => {
    const rawInvalidJson = '{ "private_key": "TEST_PRIVATE_KEY_BODY", broken_json';

    const {
      firebaseConfig,
      mockLogger,
      mockInitializeApp,
    } = setupFirebaseModule({
      readFileSyncImpl: () => rawInvalidJson,
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBeNull();
    expect(mockInitializeApp).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('Invalid JSON'),
      expect.objectContaining({
        path: SECRET_FILE_PATH,
        code: 'FIREBASE_SECRET_INVALID_JSON',
      }),
    );
    assertNoSecretsLogged(mockLogger);
    expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain('broken_json');
  });

  it('returns null when required service-account fields are missing or empty', () => {
    const {
      firebaseConfig,
      mockLogger,
      mockInitializeApp,
    } = setupFirebaseModule({
      readFileSyncImpl: () => JSON.stringify({
        project_id: 'gongo-prod-123',
        client_email: '',
      }),
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBeNull();
    expect(mockInitializeApp).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('missing required fields'),
      expect.objectContaining({
        missingFields: ['client_email', 'private_key'],
        code: 'FIREBASE_SECRET_MISSING_FIELDS',
      }),
    );
    assertNoSecretsLogged(mockLogger);
  });

  it('returns null and refuses initialization when FIREBASE_PROJECT_ID mismatches service account', () => {
    const {
      firebaseConfig,
      mockLogger,
      mockInitializeApp,
    } = setupFirebaseModule({
      firebaseProjectId: 'gongo-different-project',
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBeNull();
    expect(mockInitializeApp).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('project ID mismatch'),
      expect.objectContaining({
        configuredProjectId: 'gongo-different-project',
        serviceAccountProjectId: 'gongo-prod-123',
        code: 'FIREBASE_PROJECT_ID_MISMATCH',
      }),
    );
    assertNoSecretsLogged(mockLogger);
  });

  it('returns null and handles initializeApp failures without leaking private keys', () => {
    const {
      firebaseConfig,
      mockLogger,
    } = setupFirebaseModule({
      initializeAppImpl: () => {
        throw new Error('Failed parsing -----BEGIN PRIVATE KEY----- TEST_PRIVATE_KEY_BODY');
      },
    });

    const messaging = firebaseConfig.getFirebaseMessaging();

    expect(messaging).toBeNull();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to initialize Firebase Admin SDK'),
      expect.objectContaining({
        code: 'FIREBASE_INIT_ERROR',
        message: 'Firebase initialization error',
      }),
    );
    assertNoSecretsLogged(mockLogger);
  });

  it('returns null in test environment and preserves firebase.provider fallback behavior', async () => {
    jest.resetModules();
    const { getFirebaseMessaging, setMockFirebaseMessaging } = require('../../../src/config/firebase');
    const firebaseProvider = require('../../../src/services/notification/providers/firebase.provider');

    setMockFirebaseMessaging(null);
    expect(getFirebaseMessaging()).toBeNull();

    const result = await firebaseProvider.sendMulticast({
      tokens: ['device-token-1'],
      title: 'Test',
      body: 'Body',
    });

    expect(result).toEqual({
      successCount: 0,
      failureCount: 1,
      invalidTokens: [],
      reason: 'FCM_NOT_INITIALIZED',
    });
  });

  it('does not contain dummy or truncated Firebase credential defaults in env config', () => {
    jest.resetModules();
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_CLIENT_EMAIL;
    delete process.env.FIREBASE_PRIVATE_KEY;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

    const env = require('../../../src/config/env');

    expect(env.FIREBASE_SERVICE_ACCOUNT_PATH).toBe(SECRET_FILE_PATH);
    expect(env.FIREBASE_PROJECT_ID).toBe('');
    expect(env.FIREBASE_CLIENT_EMAIL).toBe('');
    expect(env.FIREBASE_PRIVATE_KEY).toBe('');
  });
});
