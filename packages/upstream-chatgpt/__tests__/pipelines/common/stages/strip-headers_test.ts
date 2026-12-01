import { describe, expect, test } from 'vitest';

import { stripHeaders } from '../../../../src/pipelines/common/stages/strip-headers.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, defineFacts, required } from '@floway-dev/pipeline';
import { createResponseCanary } from '@floway-dev/test-utils';

const baseSpace = defineFacts<{ 'http.headers': HttpHeaders }, { observed: HttpHeaders }>();
const canary = createResponseCanary(baseSpace);

const captureHeaders = canary.space.defineStage({
  name: 'test.capture',
  request: { needs: { 'http.headers': required<HttpHeaders>() } },
  return: { provides: { observed: required<HttpHeaders>() } },
  execute: async facts => ({ observed: facts['http.headers'] }),
});

const pipeline = canary.space.compose('test.stripHeaders', {
  entry: { 'http.headers': required<HttpHeaders>() },
  exit: { observed: required<HttpHeaders>() },
  stages: [canary.assert, stripHeaders, canary.inject],
  ending: captureHeaders,
});

describe('chatgpt.stripHeaders', () => {
  test('keeps only allowlisted Codex headers and preserves response canary', async () => {
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    try {
      const call = host.run(asEntry(pipeline), {
        'http.headers': [
          ['originator', 'caller'],
          ['Session-Id', 's-1'],
          ['session_id', 's-2'],
          ['thread-id', 't-1'],
          ['x-client-request-id', 'req-1'],
          ['x-codex-image-turn-id', 'img-1'],
          ['x-codex-turn-metadata', '{"turn_id":"1"}'],
          ['x-codex-window-id', 'w-1'],
          ['authorization', 'Bearer client-secret'],
          ['cf-connecting-ip', '203.0.113.10'],
          ['x-real-ip', '203.0.113.10'],
          ['openai-beta', 'responses=experimental'],
          ['x-codex-beta-features', 'responses_websockets=2026-02-06'],
          ['x-private', 'drop'],
        ],
      }, { services: {} });
      const answer = await call;
      expect(answer.observed).toEqual([
        ['originator', 'caller'],
        ['Session-Id', 's-1'],
        ['session_id', 's-2'],
        ['thread-id', 't-1'],
        ['x-client-request-id', 'req-1'],
        ['x-codex-image-turn-id', 'img-1'],
        ['x-codex-turn-metadata', '{"turn_id":"1"}'],
        ['x-codex-window-id', 'w-1'],
      ]);
      host.discard(call);
    } finally {
      host.close();
    }
  });
});
