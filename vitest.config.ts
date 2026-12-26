import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // PDF-parsing tests overrun the 5s default while the pre-push hook's other jobs compete.
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'lcov'],
      // The CLI dispatcher and the server bootstrap: no test imports them.
      exclude: ['src/cli/**', 'src/service/server.ts'],
      // Per file, or a wholly untested new module hides behind the total.
      thresholds: { perFile: true, lines: 85, functions: 85, statements: 85, branches: 80 },
    },
  },
});
