import { expect, test } from 'vitest';

import { resolveConfiguredWebSearchBackend, testWebSearchConfigConnection } from '../src/backend.ts';
import { DEFAULT_WEB_SEARCH_CONFIG, FIXED_WEB_SEARCH_CONFIG_TEST_QUERY } from '../src/config.ts';
import { assertEquals } from '@floway-dev/test-utils';

test('resolveConfiguredWebSearchBackend returns disabled, missing-credential, or enabled', () => {
  assertEquals(resolveConfiguredWebSearchBackend(DEFAULT_WEB_SEARCH_CONFIG), {
    type: 'disabled',
  });

  assertEquals(
    resolveConfiguredWebSearchBackend({
      ...DEFAULT_WEB_SEARCH_CONFIG,
      backend: 'tavily',
      microsoftWebIq: { apiKey: 'ms-test' },
    }),
    {
      type: 'missing-credential',
      backend: 'tavily',
    },
  );

  const resolved = resolveConfiguredWebSearchBackend({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    backend: 'microsoft-web-iq',
    tavily: { apiKey: 'tvly-test' },
    microsoftWebIq: { apiKey: 'ms-test' },
  });

  assertEquals(resolved.type, 'enabled');
  if (resolved.type !== 'enabled') {
    throw new Error('expected enabled provider');
  }
  assertEquals(resolved.backend, 'microsoft-web-iq');
});

test('testWebSearchConfigConnection returns structured disabled and missing-credential errors', async () => {
  expect(await testWebSearchConfigConnection(DEFAULT_WEB_SEARCH_CONFIG)).toMatchObject({
    ok: false,
    backend: 'disabled',
    query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY,
    error: {
      code: 'disabled',
    },
  });

  expect(
    await testWebSearchConfigConnection({
      ...DEFAULT_WEB_SEARCH_CONFIG,
      backend: 'tavily',
      microsoftWebIq: { apiKey: 'ms-test' },
    }),
  ).toMatchObject(
    {
      ok: false,
      backend: 'tavily',
      query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY,
      error: {
        code: 'missing_credential',
      },
    },
  );
});
