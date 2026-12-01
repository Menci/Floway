import { expect, test } from 'vitest';

import { kimiCodeCommonFacts } from '../../../../src/pipelines/common/facts.ts';
import { kimiCodeAuthStage } from '../../../../src/pipelines/common/stages/auth.ts';
import { config, record } from '../../../fixtures.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { revealSecret } from '@floway-dev/pipeline/transport';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamSnapshot } from '@floway-dev/upstream';

test('auth attaches a Secret Bearer header, preserves unrelated headers, and forwards response canary', async () => {
  const seen: HttpHeaders[] = [];
  const canary = createResponseCanary(kimiCodeCommonFacts);
  const capture = canary.space.defineStage({
    name: 'test.capture',
    request: { needs: { 'http.headers': required<HttpHeaders>() } },
    return: { provides: {} },
    async execute(facts) {
      seen.push(facts['http.headers']);
      return {};
    },
  });

  const pipeline = canary.space.compose('test.auth', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
    },
    exit: {},
    stages: [canary.assert, kimiCodeAuthStage, canary.inject],
    ending: capture,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(asEntry(pipeline), {
    'http.headers': [['content-type', 'application/json'], ['authorization', 'stale']],
    upstream: toUpstreamSnapshot(record()),
  }, { services: createTestUpstreamServices() });
  await call;
  host.discard(call);
  host.close();

  expect(seen).toHaveLength(1);
  expect(JSON.stringify(seen[0])).toBe('[["content-type","application/json"],["authorization","[secret]"]]');
  const authorization = seen[0]!.find(([name]) => name === 'authorization')?.[1];
  if (authorization === undefined || typeof authorization === 'string') {
    throw new Error('Expected Secret authorization header value');
  }
  expect(revealSecret(authorization)).toBe(`Bearer ${config.apiKey}`);
});

test('auth rejects non-kimi-code upstreams loudly', async () => {
  const capture = kimiCodeCommonFacts.defineStage({
    name: 'test.capture',
    request: { needs: { 'http.headers': required<HttpHeaders>() } },
    return: { provides: {} },
    async execute() { return {}; },
  });
  const pipeline = kimiCodeCommonFacts.compose('test.auth.invalid', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
    },
    exit: {},
    stages: [kimiCodeAuthStage],
    ending: capture,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(asEntry(pipeline), {
    'http.headers': [],
    upstream: toUpstreamSnapshot(record({ kind: 'custom' })),
  }, { services: createTestUpstreamServices() });
  await expect(call).rejects.toThrow('Expected kimi-code upstream, got custom');
  host.discard(call);
  host.close();
});
