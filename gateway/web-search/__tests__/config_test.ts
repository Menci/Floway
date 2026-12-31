import { test } from 'vitest';

import { DEFAULT_WEB_SEARCH_CONFIG, loadWebSearchConfig, parseWebSearchConfigStrict } from '../src/config.ts';
import type { WebSearchConfig } from '../src/types.ts';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo, createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

test('loadWebSearchConfig strict-parses a stored row and trims valid api keys', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);

  await repo.webSearchConfig.save({
    backend: 'jina',
    tavily: { apiKey: '  tvly-trim  ' },
    microsoftWebIq: { apiKey: '  ms-trim  ' },
    jina: { apiKey: '  jina-trim  ' },
    deepseek: { apiKey: '  deepseek-trim  ' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });

  assertEquals(await loadWebSearchConfig(), {
    backend: 'jina',
    tavily: { apiKey: 'tvly-trim' },
    microsoftWebIq: { apiKey: 'ms-trim' },
    jina: { apiKey: 'jina-trim' },
    deepseek: { apiKey: 'deepseek-trim' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });
});

test('parseWebSearchConfigStrict throws on missing required fields', () => {
  assertThrows(
    () => parseWebSearchConfigStrict({ ...DEFAULT_WEB_SEARCH_CONFIG, tavily: {} }),
    Error,
  );
});

test('parseWebSearchConfigStrict requires upstream and model when passthrough is enabled', () => {
  assertThrows(() => parseWebSearchConfigStrict({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    passthroughOpenAiSearch: { enabled: true, upstreamId: '', model: '' },
  }), Error);
});

test('current SQL schema round-trips Microsoft Web IQ and DeepSeek credentials', async () => {
  const repo = new SqlRepo(await createSqliteTestDb());
  initRepo(repo);

  const config: WebSearchConfig = {
    ...DEFAULT_WEB_SEARCH_CONFIG,
    backend: 'deepseek',
    microsoftWebIq: { apiKey: 'web-iq-test' },
    deepseek: { apiKey: 'deepseek-test' },
  };
  await repo.webSearchConfig.save(config);
  assertEquals(await loadWebSearchConfig(), config);
});
