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
    keenable: { apiKey: '  kn-trim  ' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });

  assertEquals(await loadWebSearchConfig(), {
    backend: 'jina',
    tavily: { apiKey: 'tvly-trim' },
    microsoftWebIq: { apiKey: 'ms-trim' },
    jina: { apiKey: 'jina-trim' },
    keenable: { apiKey: 'kn-trim' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });
});

test('parseWebSearchConfigStrict throws on missing required fields', () => {
  assertThrows(
    () => parseWebSearchConfigStrict({ backend: 'disabled', tavily: {}, microsoftWebIq: { apiKey: '' }, jina: { apiKey: '' } }),
    Error,
  );
});

test('parseWebSearchConfigStrict requires upstream and model when passthrough is enabled', () => {
  assertThrows(() => parseWebSearchConfigStrict({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    passthroughOpenAiSearch: { enabled: true, upstreamId: '', model: '' },
  }), Error);
});

test('current SQL schema round-trips Microsoft Web IQ configuration', async () => {
  const repo = new SqlRepo(await createSqliteTestDb());
  initRepo(repo);

  const config: WebSearchConfig = {
    backend: 'microsoft-web-iq',
    tavily: { apiKey: '' },
    microsoftWebIq: { apiKey: 'web-iq-test' },
    jina: { apiKey: '' },
    keenable: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  };
  await repo.webSearchConfig.save(config);
  assertEquals(await loadWebSearchConfig(), config);
});

test('current SQL schema round-trips Keenable configuration', async () => {
  const repo = new SqlRepo(await createSqliteTestDb());
  initRepo(repo);

  const config: WebSearchConfig = {
    backend: 'keenable',
    tavily: { apiKey: '' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    keenable: { apiKey: 'kn-test-key' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  };
  await repo.webSearchConfig.save(config);
  assertEquals(await loadWebSearchConfig(), config);
});
