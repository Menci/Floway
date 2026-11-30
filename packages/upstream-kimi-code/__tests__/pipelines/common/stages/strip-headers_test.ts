import { expect, test } from 'vitest';

import { kimiCodeCommonFacts } from '../../../../src/pipelines/common/facts.ts';
import { dropAllInboundHeaders, keepAnthropicBetaHeader } from '../../../../src/pipelines/common/lib/request.ts';
import { createStripHeadersStage } from '../../../../src/pipelines/common/stages/strip-headers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';

test('strip-headers filters inbound headers by policy and preserves response canary', async () => {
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

  const inbound: HttpHeaders = [
    ['authorization', 'Bearer client'],
    ['anthropic-beta', 'one'],
    ['Anthropic-Beta', 'two'],
    ['x-custom', 'drop'],
  ];

  for (const [name, keep, expected] of [
    ['openai', dropAllInboundHeaders, []],
    ['anthropic', keepAnthropicBetaHeader, [['anthropic-beta', 'one'], ['Anthropic-Beta', 'two']]],
  ] as const) {
    seen.length = 0;
    const pipeline = canary.space.compose(`test.strip.${name}`, {
      entry: { 'http.headers': required<HttpHeaders>() },
      exit: {},
      stages: [canary.assert, createStripHeadersStage(`kimi-code.test.${name}`, keep), canary.inject],
      ending: capture,
    });
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(asEntry(pipeline), { 'http.headers': inbound }, { services: createTestUpstreamServices() });
    await call;
    host.discard(call);
    host.close();
    expect(seen).toEqual([expected]);
  }
});
