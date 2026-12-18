import { defineConfig } from 'vitest/config';

import { requireNamedTestFiles } from '../repo/src/verification-scope.ts';

requireNamedTestFiles();

export default defineConfig({
  test: {
    include: ['__tests__/**/*_test.ts'],
    environment: 'node',
  },
});
