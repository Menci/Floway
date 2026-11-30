import { expect, test } from 'vitest';

import { CLAUDE_CODE_HEADERS_HAIKU, CLAUDE_CODE_HEADERS_SONNET_OPUS } from '../../../../../src/headers.ts';
import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { dial } from '../../../../../src/pipelines/chat/anthropic-messages/stages/dial.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModel } from '@floway-dev/test-utils';
import { toUpstreamModelSnapshot, type UpstreamModelSnapshot, type UpstreamOutcome } from '@floway-dev/upstream';

const sonnetModel = toUpstreamModelSnapshot(stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: 'claude-sonnet-4-5-20250929',
  endpoints: { anthropicMessages: {} },
}));

const haikuModel = toUpstreamModelSnapshot(stubUpstreamModel({
  id: 'claude-haiku-4-5',
  upstreamModelId: 'claude-haiku-4-5-20251001',
  endpoints: { anthropicMessages: {} },
}));

const runDial = async (options: {
  shaped: boolean;
  model?: UpstreamModelSnapshot;
  headers?: HttpHeaders;
  payload?: AnthropicMessagesPayload;
  downstreamResponse: () => { http: HttpResponseFact | null; 'http.error'?: HttpStreamError };
}) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  let capturedRequest: Record<string, unknown> | undefined;
  const ending = canary.space.defineStage({
    name: 'test.http',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
    },
    async execute(facts) {
      capturedRequest = facts;
      return options.downstreamResponse();
    },
  });

  const pipeline = canary.space.compose('test.dial', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      payload: required<AnthropicMessagesPayload>(),
      model: required<UpstreamModelSnapshot>(),
      'claudeCode.shaped': required<boolean>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
    },
    stages: [canary.assert, dial, canary.inject],
    ending,
  });

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const call = host.run(asEntry(pipeline), {
    'http.headers': options.headers ?? [],
    payload: options.payload ?? { model: 'public-alias', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, stream: false },
    model: options.model ?? sonnetModel,
    'claudeCode.shaped': options.shaped,
  }, { services: createTestUpstreamServices() });
  const answer = await call;
  host.discard(call);
  host.close();
  return { answer, capturedRequest: capturedRequest! };
};

test('dial consumes payload and claudeCode.shaped, serializes Uint8Array body with dated model and stream:true, and preserves canary', async () => {
  const head: HttpResponseFact = { status: 200, statusText: 'OK', headers: [], body: null };
  const { answer, capturedRequest } = await runDial({
    shaped: false,
    headers: [['x-ignored', 'value']],
    downstreamResponse: () => ({ http: head }),
  });

  expect('payload' in capturedRequest).toBe(false);
  expect('claudeCode.shaped' in capturedRequest).toBe(false);
  expect(capturedRequest['http.url']).toBe('https://api.anthropic.com/v1/messages?beta=true');
  expect(capturedRequest['http.method']).toBe('POST');
  expect(capturedRequest['http.headers']).toEqual(Object.entries(CLAUDE_CODE_HEADERS_SONNET_OPUS));
  expect(capturedRequest['http.body']).toBeInstanceOf(Uint8Array);
  expect(JSON.parse(new TextDecoder().decode(capturedRequest['http.body'] as Uint8Array))).toEqual({
    model: 'claude-sonnet-4-5-20250929',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 16,
    stream: true,
  });
  expect(answer).toEqual({ http: head });
});

test('dial selects Haiku mimicry headers for unshaped Haiku and preserves shaped headers with default content-type', async () => {
  const haiku = await runDial({
    shaped: false,
    model: haikuModel,
    downstreamResponse: () => ({ http: { status: 200, statusText: 'OK', headers: [], body: null } }),
  });
  expect(haiku.capturedRequest['http.headers']).toEqual(Object.entries(CLAUDE_CODE_HEADERS_HAIKU));

  const shaped = await runDial({
    shaped: true,
    headers: [['user-agent', 'claude-cli/2.1.280 (external, cli)'], ['anthropic-beta', 'oauth-2025-04-20']],
    downstreamResponse: () => ({ http: { status: 200, statusText: 'OK', headers: [], body: null } }),
  });
  expect(shaped.capturedRequest['http.headers']).toEqual([
    ['user-agent', 'claude-cli/2.1.280 (external, cli)'],
    ['anthropic-beta', 'oauth-2025-04-20'],
    ['content-type', 'application/json'],
  ]);
});

test('dial consumes http.error into Anthropic transport and abort outcomes while preserving canary', async () => {
  const transportCause = new HttpTransportError(new Error('ECONNRESET'));
  const transport = await runDial({
    shaped: false,
    downstreamResponse: () => ({ http: null, 'http.error': { kind: 'transport', cause: transportCause } }),
  });
  expect(transport.answer).toMatchObject({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        type: 'error',
        error: { type: 'api_error', message: 'ECONNRESET' },
      },
    },
  });

  const aborted = await runDial({
    shaped: false,
    downstreamResponse: () => ({ http: null, 'http.error': { kind: 'abort', cause: new Error('cancelled') } }),
  });
  expect(aborted.answer).toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'local',
      error: {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Upstream request cancelled' },
      },
    },
  });
});
