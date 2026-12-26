import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'lcov'],
      // CLI shells and the server bootstrap: no test imports them.
      exclude: [
        'src/{backfill-history,discover-sources,ingest,mark-deployed,paused-staleness}.ts',
        'src/{publish-feed,record-extraction,source-state}.ts',
        'src/service/server.ts',
      ],
      // Per file, or a wholly untested new module hides behind the total.
      thresholds: { perFile: true, lines: 85, functions: 85, statements: 85, branches: 80 },
    },
  },
});
