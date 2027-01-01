import { expect, test } from 'vitest';

import { resolveConfiguredWebSearchBackend, testWebSearchConfigConnection } from '../src/backend.ts';
import { DEFAULT_WEB_SEARCH_CONFIG, FIXED_WEB_SEARCH_CONFIG_TEST_QUERY } from '../src/config.ts';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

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

test('connection checks report configuration errors and redact credentials echoed by the backend', async () => {
  const failure = { ok: false, query: FIXED_WEB_SEARCH_CONFIG_TEST_QUERY };
  expect(await testWebSearchConfigConnection(DEFAULT_WEB_SEARCH_CONFIG)).toMatchObject({
    ...failure, backend: 'disabled', error: { code: 'disabled' },
  });
  const missing = await testWebSearchConfigConnection({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily' });
  expect(missing).toMatchObject({ ...failure, backend: 'tavily', error: { code: 'missing_credential' } });

  const denied = await withMockedFetch(
    request => jsonResponse({ error: { message: `Invalid ${request.headers.get('authorization')}` } }, 401),
    () => testWebSearchConfigConnection({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'deepseek', deepseek: { apiKey: 'test-only-key' } }),
  );
  expect(denied).toMatchObject({
    ...failure, backend: 'deepseek', error: { code: 'unavailable', message: 'Invalid Bearer [REDACTED]' },
  });
});
