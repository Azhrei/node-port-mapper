import { defineConfig } from 'vitest/config';

// End-to-end tests that talk to real network devices. The owner runs these locally with
// `npm run test:e2e`. They are never part of `npm test` or CI.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/e2e/**/*.e2e.test.ts'],
    passWithNoTests: true,
    testTimeout: 150_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
