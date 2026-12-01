import { expect, test } from 'vitest';

import { stripAzureHeaders } from '../../../../src/pipelines/common/stages/strip-headers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, defineFacts, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import type { UpstreamServices } from '@floway-dev/upstream';

const space = defineFacts<{ 'http.headers': HttpHeaders }, { ok: boolean }, UpstreamServices>();

test('stripAzureHeaders clears inbound headers and preserves response canary', async () => {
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

  const entry = asEntry(canary.space.compose('test.strip-headers', {
    entry: { 'http.headers': required<HttpHeaders>() },
    exit: { ok: required<boolean>() },
    stages: [canary.assert, stripAzureHeaders, canary.inject],
    ending,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(
    entry,
    { 'http.headers': [['authorization', 'Bearer client'], ['x-trace-id', 'trace'], ['anthropic-beta', 'one']] },
    { services: createTestUpstreamServices() },
  );
  await expect(call).resolves.toEqual({ ok: true });
  host.discard(call);
  host.close();

  expect(forwarded).toEqual([]);
});
