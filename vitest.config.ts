import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      // Just below the current numbers: raise them as coverage grows.
      thresholds: { statements: 90, branches: 84, functions: 92, lines: 90 },
    },
  },
});
