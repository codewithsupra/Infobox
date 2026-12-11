/** @type {import('jest').Config} */
const base = { preset: 'ts-jest', testEnvironment: 'node', clearMocks: true };

module.exports = {
  projects: [
    { ...base, displayName: 'unit', roots: ['<rootDir>/tests/unit'], testMatch: ['**/*.test.ts'] },
    {
      // Runs against a live Supabase (or the local PostgREST stack in tests/integration/local-stack).
      // Never skipped: if the database or schema is missing, the global setup fails the whole run with the reason.
      ...base,
      displayName: 'integration',
      roots: ['<rootDir>/tests/integration'],
      testMatch: ['**/*.int.test.ts'],
      globalSetup: '<rootDir>/tests/integration/global-setup.ts',
      setupFiles: ['<rootDir>/tests/integration/setup-env.ts'],
      testTimeout: 30000,
    },
  ],
};
