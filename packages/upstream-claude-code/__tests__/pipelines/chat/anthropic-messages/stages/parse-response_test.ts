import { expect, test } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { parseResponse } from '../../../../../src/pipelines/chat/anthropic-messages/stages/parse-response.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const encoder = new TextEncoder();

const runParseResponse = async (options: {
  http: { status: number; statusText?: string; headers: HttpHeaders; bodyText?: string | null } | null;
  outcome?: UpstreamOutcome<'anthropicMessages'>;
}) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  const ending = canary.space.defineStage({
    name: 'test.http',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
    async execute(_facts, scope) {
      if (options.http === null) {
        return {
          http: null,
          ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
        };
      }
      const { status, statusText = '', headers, bodyText = null } = options.http;
      const body = bodyText === null
        ? null
        : scope.createStream(async function* () {
            yield { ok: true, value: encoder.encode(bodyText) };
          });
      return {
        http: { status, statusText, headers, body },
        ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
      };
    },
  });

  const pipeline = canary.space.compose('test.parse-response', {
    entry: {},
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
    stages: [canary.assert, parseResponse, canary.inject],
    ending,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(asEntry(pipeline), {}, { services: createTestUpstreamServices() });
  try {
    const answer = await call;
    const events = [];
    if (answer.outcome.kind === 'stream') {
      for await (const item of host.read(answer.outcome.stream)) events.push(item);
    }
    return { answer, events };
  } finally {
    host.discard(call);
    host.close();
  }
};

test('parse-response decodes SSE streams and passes through pre-settled outcomes while preserving response canary', async () => {
  const streamed = await runParseResponse({
    http: {
      status: 200,
      statusText: 'OK',
      headers: [['content-type', 'text/event-stream']],
      bodyText: 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    },
  });
  expect(streamed.answer.http).toEqual({
    status: 200,
    statusText: 'OK',
    headers: [['content-type', 'text/event-stream']],
    body: null,
  });
  expect(streamed.events).toEqual([{ ok: true, value: { type: 'message_stop' } }]);

  const settledOutcome: UpstreamOutcome<'anthropicMessages'> = {
    kind: 'error',
    source: 'local',
    error: { type: 'error', error: { type: 'claude_code_upstream_unavailable', message: 'offline' } },
  };
  const passthrough = await runParseResponse({
    http: null,
    outcome: settledOutcome,
  });
  expect(passthrough.answer).toEqual({ http: null, outcome: settledOutcome });
});

test('parse-response turns non-SSE 2xx responses into a 502 Anthropic api_error', async () => {
  const { answer } = await runParseResponse({
    http: {
      status: 200,
      statusText: 'OK',
      headers: [['content-type', 'text/html']],
      bodyText: '<html>unexpected landing page</html>',
    },
  });
  expect(answer).toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        type: 'error',
        error: {
          type: 'api_error',
          message: expect.stringContaining('content-type "text/html"'),
        },
      },
    },
  });
});

test.each([
  [302, 'api_error', '<html>Redirected</html>'],
  [400, 'invalid_request_error', 'Bad Request plain text'],
  [429, 'rate_limit_error', 'Too Many Requests'],
  [503, 'api_error', 'Service Unavailable'],
] as const)('parse-response wraps non-JSON HTTP %i errors into Anthropic %s envelope', async (status, expectedType, bodyText) => {
  const { answer } = await runParseResponse({
    http: {
      status,
      headers: [['content-type', 'text/plain']],
      bodyText,
    },
  });
  expect(answer).toEqual({
    http: { status, statusText: '', headers: [['content-type', 'text/plain']], body: null },
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        type: 'error',
        error: {
          type: expectedType,
          message: bodyText,
        },
      },
    },
  });
});

test('parse-response throws when both http and outcome are absent', async () => {
  await expect(runParseResponse({ http: null }))
    .rejects.toThrow('Claude Code requires HTTP response headers or a dial error');
});
