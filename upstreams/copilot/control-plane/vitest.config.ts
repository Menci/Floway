import { defineConfig } from 'vitest/config';

import { requireNamedTestFiles } from '../../../tools/repo/src/verification-scope.ts';

requireNamedTestFiles();

export default defineConfig({
  test: {
    include: ['__tests__/**/*_test.ts'],
    environment: 'node',
    setupFiles: ['@floway-dev/gateway-runtime/testing/setup'],
  },
});
