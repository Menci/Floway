import { expect, test } from 'vitest';

import { stripAuthenticationHeaders } from '../../../../../src/data-plane/pipelines/common/stages/strip-auth-headers.ts';
import { createTestHost } from '../helpers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, defineFacts, required } from '@floway-dev/pipeline';
import { createResponseCanary } from '@floway-dev/test-utils';

test('stripAuthenticationHeaders removes all Floway auth headers, preserves others, and preserves response canary', async () => {
  const base = defineFacts<{ 'http.headers': HttpHeaders }, { seenHeaders: HttpHeaders }>();
  const canary = createResponseCanary(base);
  const terminal = canary.space.defineStage({
    name: 'capture-headers',
    request: { needs: { 'http.headers': required<HttpHeaders>() } },
    return: { provides: { seenHeaders: required<HttpHeaders>() } },
    async execute(facts) {
      return { seenHeaders: facts['http.headers'] };
    },
  });

  const pipeline = canary.space.compose('test.strip-auth', {
    entry: { 'http.headers': required<HttpHeaders>() },
    exit: { seenHeaders: required<HttpHeaders>() },
    stages: [canary.assert, stripAuthenticationHeaders, canary.inject],
    ending: terminal,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(
    asEntry(pipeline),
    {
      'http.headers': [
        ['authorization', 'Bearer secret'],
        ['x-api-key', 'key-1'],
        ['x-goog-api-key', 'key-2'],
        ['x-floway-session', 'sess-1'],
        ['cookie', 'session=abc'],
        ['content-type', 'application/json'],
        ['x-custom-trace', 'trace-123'],
      ],
    },
    { services: {} },
  );
  const result = await call;

  expect(result.seenHeaders).toEqual([
    ['content-type', 'application/json'],
    ['x-custom-trace', 'trace-123'],
  ]);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});
