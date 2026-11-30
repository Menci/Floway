import { expect, test } from 'vitest';

import { filterAzureAnthropicHeaders } from '../../../../../src/pipelines/chat/common/stages/filter-anthropic-headers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, defineFacts, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import type { UpstreamServices } from '@floway-dev/upstream';

const space = defineFacts<{ 'http.headers': HttpHeaders }, { ok: boolean }, UpstreamServices>();

test('filterAzureAnthropicHeaders preserves only anthropic-beta headers case-insensitively and preserves response canary', async () => {
  const canary = createResponseCanary(space);
  let forwarded: HttpHeaders | undefined;

  const ending = space.defineStage({
    name: 'test.ending',
    request: { needs: { 'http.headers': required<HttpHeaders>() } },
    return: { provides: { ok: required<boolean>() } },
    async execute(facts) {
      forwarded = facts['http.headers'];
      return { ok: true };
    },
  });

  const entry = asEntry(canary.space.compose('test.filter-anthropic-headers', {
    entry: { 'http.headers': required<HttpHeaders>() },
    exit: { ok: required<boolean>() },
    stages: [canary.assert, filterAzureAnthropicHeaders, canary.inject],
    ending,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    entry,
    {
      'http.headers': [
        ['Anthropic-Beta', 'one'],
        ['anthropic-beta', 'two'],
        ['anthropic-version', '2020-01-01'],
        ['x-api-key', 'client-secret'],
        ['x-custom', 'dropped'],
      ],
    },
    { services: createTestUpstreamServices() },
  );
  await expect(call).resolves.toEqual({ ok: true });
  host.discard(call);
  host.close();

  expect(forwarded).toEqual([
    ['Anthropic-Beta', 'one'],
    ['anthropic-beta', 'two'],
  ]);
});
