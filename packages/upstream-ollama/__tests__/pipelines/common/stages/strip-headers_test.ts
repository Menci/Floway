import { expect, test } from 'vitest';

import { createStripHeaders } from '../../../../src/pipelines/common/stages/strip-headers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, defineFacts, required } from '@floway-dev/pipeline';
import { createResponseCanary } from '@floway-dev/test-utils';

const baseSpace = defineFacts<{ 'http.headers': HttpHeaders }, { forwarded: HttpHeaders }>();

const runStrip = async (allowlist: readonly string[], headers: HttpHeaders) => {
  const canary = createResponseCanary(baseSpace);
  const capture = canary.space.defineStage({
    name: 'test.capture',
    request: { needs: { 'http.headers': required<HttpHeaders>() } },
    return: { provides: { forwarded: required<HttpHeaders>() } },
    async execute(facts) {
      return { forwarded: facts['http.headers'] };
    },
  });
  const pipeline = canary.space.compose('test.strip-headers', {
    entry: { 'http.headers': required<HttpHeaders>() },
    exit: { forwarded: required<HttpHeaders>() },
    stages: [canary.assert, createStripHeaders(allowlist), canary.inject],
    ending: capture,
  });
  const host = createHostScope({ signal: new AbortController().signal, waitUntil() {} });
  const call = host.run(asEntry(pipeline), { 'http.headers': headers }, { services: {} });
  try {
    return (await call).forwarded;
  } finally {
    host.discard(call);
    host.close();
  }
};

test('drops every inbound header when the allowlist is empty and preserves the response canary', async () => {
  const forwarded = await runStrip([], [
    ['authorization', 'Bearer floway-key'],
    ['anthropic-beta', 'beta-1'],
    ['x-custom', 'value'],
  ]);
  expect(forwarded).toEqual([]);
});

test('keeps allowlisted headers case-insensitively with multiplicity and preserves identity when unchanged', async () => {
  const forwarded = await runStrip(['anthropic-beta'], [
    ['Authorization', 'Bearer floway-key'],
    ['Anthropic-Beta', 'beta-a'],
    ['anthropic-beta', 'beta-b'],
    ['content-type', 'application/json'],
  ]);
  expect(forwarded).toEqual([
    ['Anthropic-Beta', 'beta-a'],
    ['anthropic-beta', 'beta-b'],
  ]);

  const alreadyClean: HttpHeaders = [['anthropic-beta', 'beta-only']];
  const kept = await runStrip(['anthropic-beta'], alreadyClean);
  expect(kept).toBe(alreadyClean);
});
