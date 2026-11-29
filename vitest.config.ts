import { defineConfig } from 'vitest/config';

// Unit tests. These run on every iteration with `npm test`.
// End-to-end tests live in test/e2e and use vitest.e2e.config.ts instead.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['test/e2e/**', 'node_modules/**', 'dist/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'html'],
      reportsDirectory: 'coverage',
    },
  },
});
