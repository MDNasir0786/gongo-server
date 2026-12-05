'use strict';

module.exports = {
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/tests/**/*.test.js',
  ],
  setupFiles: [
    '<rootDir>/tests/setup.js',
  ],
  globalSetup: '<rootDir>/tests/setup.js',
  moduleNameMapper: {
    '^(\\.\\./)+src/(.*)$': [
      '<rootDir>/src/$2',
      '<rootDir>/Customer/src/$2',
      '<rootDir>/Partner/src/$2',
      '<rootDir>/Admin/src/$2',
    ],
    '^(\\.\\./)+database/migrations/(.*)$': '<rootDir>/Customer/database/migrations/$2',
  },
  verbose: true,
  forceExit: true,
  testTimeout: 15000,
};
