import { describe, expect, test } from 'vitest';

import {
  extractWireErrorEvents,
  translateEventStream,
} from '../../../../../../src/data-plane/pipelines/chat/common/lib/translate.ts';
import { SidecarDomain } from '../../../../../../src/data-plane/pipelines/common/lib/sidecar-codec.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../../src/data-plane/pipelines/common/services.ts';
import { InMemoryRepo } from '../../../../../repo/memory.ts';
import type { HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  defineFacts,
  required,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  routeAnthropicMessagesViaOpenAIResponses,
  routeGeminiGenerateContentViaAnthropicMessages,
  routeOpenAIChatCompletionsViaAnthropicMessages,
} from '@floway-dev/translate';

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_translate_test',
    userId: 1,
    name: 'translate-test',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: false },
};

const makeServices = (): GatewayServices => createGatewayServices({
  auth: testAuth,
  repo: new InMemoryRepo(),
  runtimeLocation: 'TEST',
  plugins: new Map(),
  serverSecret: '00'.repeat(32),
});

const runTranslatedStream = async <TargetEvent, SourceEvent>(
  targetItems: readonly Result<TargetEvent, ProtocolStreamError<HttpStreamError>>[],
  translateEvents: (events: AsyncIterable<TargetEvent>) => AsyncIterable<SourceEvent>,
  services = makeServices(),
): Promise<readonly Result<SourceEvent, ProtocolStreamError<HttpStreamError>>[]> => {
  type Rq = { readonly run: true };
  type Rs = { readonly stream: ManagedStream<SourceEvent, ProtocolStreamError<HttpStreamError>> };
  const space = defineFacts<Rq, Rs, GatewayServices>();
  const stage = space.defineStage({
    name: 'translate-test',
    request: { needs: { run: required<true>() } },
    return: { provides: { stream: required<ManagedStream<SourceEvent, ProtocolStreamError<HttpStreamError>>>() } },
    execute: async (_facts, scope) => {
      const inner = scope.createStream<TargetEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
        for (const item of targetItems) yield item;
      });
      return { stream: translateEventStream(inner, scope, translateEvents) };
    },
  });

  const entry = asEntry(space.compose('test:translate-stream', {
    entry: { run: required<true>() },
    exit: { stream: required<ManagedStream<SourceEvent, ProtocolStreamError<HttpStreamError>>>() },
    stages: [],
    ending: stage,
  }));

  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => undefined });
  const call = host.run(entry, { run: true }, { services });
  const out = await call;
  const collected: Result<SourceEvent, ProtocolStreamError<HttpStreamError>>[] = [];
  for await (const item of host.read(out.stream)) {
    collected.push(item);
  }
  host.discard(call);
  host.close();
  return collected;
};

describe('translateEventStream', () => {
  test('translates an Anthropic streaming wire error into an OpenAI Chat Completions error event', async () => {
    const services = makeServices();
    const trip = await routeOpenAIChatCompletionsViaAnthropicMessages(
      {
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hello' }],
        stream: true,
      },
      { sidecarCodec: services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn) },
    );
    expect(trip.type).toBe('trip');
    if (trip.type !== 'trip') return;

    const results = await runTranslatedStream<AnthropicMessagesStreamEventEx, OpenAIChatCompletionsStreamEvent>(
      [
        {
          ok: true,
          value: {
            type: 'message_start',
            message: {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              content: [],
              stop_reason: null,
              stop_details: null,
              stop_sequence: null,
              container: null,
              usage: createAnthropicMessagesUsage(5, 0),
            },
          },
        },
        {
          ok: false,
          error: {
            kind: 'protocol',
            cause: new Error('Overloaded'),
            eventName: 'error',
            event: {
              type: 'error',
              error: { type: 'overloaded_error', message: 'Upstream is overloaded' },
            },
          },
        },
      ],
      trip.events,
      services,
    );

    const errorEvent = results.find(
      (item): item is { ok: true; value: OpenAIChatCompletionsStreamEvent } =>
        item.ok && 'error' in item.value,
    );
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.value).toMatchObject({
      error: {
        message: 'Upstream is overloaded',
      },
    });
    expect(results.some(item => !item.ok)).toBe(false);
  });

  test('translates an Anthropic streaming wire error into a Gemini GenerateContent error event', async () => {
    const services = makeServices();
    const trip = await routeGeminiGenerateContentViaAnthropicMessages(
      {
        model: 'claude-sonnet-4-5',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      },
      { sidecarCodec: services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn) },
    );
    expect(trip.type).toBe('trip');
    if (trip.type !== 'trip') return;

    const results = await runTranslatedStream<AnthropicMessagesStreamEventEx, GeminiGenerateContentStreamEvent>(
      [
        {
          ok: true,
          value: {
            type: 'message_start',
            message: {
              id: 'msg_2',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              content: [],
              stop_reason: null,
              stop_details: null,
              stop_sequence: null,
              container: null,
              usage: createAnthropicMessagesUsage(5, 0),
            },
          },
        },
        {
          ok: false,
          error: {
            kind: 'protocol',
            cause: new Error('Rate limited'),
            eventName: 'error',
            event: {
              type: 'error',
              error: { type: 'rate_limit_error', message: 'Too many requests' },
            },
          },
        },
      ],
      trip.events,
      services,
    );

    const errorEvent = results.find(
      (item): item is { ok: true; value: GeminiGenerateContentStreamEvent } =>
        item.ok && 'error' in item.value,
    );
    expect(errorEvent).toBeDefined();
    expect(errorEvent!.value).toMatchObject({
      error: {
        message: 'Too many requests',
      },
    });
    expect(results.some(item => !item.ok)).toBe(false);
  });

  test('translates an OpenAI Responses bio_policy composite SSE failure into an Anthropic refusal stop_reason', async () => {
    const services = makeServices();
    const trip = await routeAnthropicMessagesViaOpenAIResponses(
      {
        model: 'gpt-5',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'hello' }],
        stream: true,
      },
      { sidecarCodec: services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn) },
    );
    expect(trip.type).toBe('trip');
    if (trip.type !== 'trip') return;

    const results = await runTranslatedStream<OpenAIResponsesStreamEventEx, AnthropicMessagesStreamEventEx>(
      [
        {
          ok: true,
          value: {
            type: 'response.created',
            sequence_number: 0,
            response: {
              id: 'resp_policy',
              object: 'response',
              created_at: 1,
              model: 'gpt-5',
              status: 'in_progress',
              output: [],
              incomplete_details: null,
              error: null,
            },
          },
        },
        {
          ok: false,
          error: {
            kind: 'protocol',
            cause: new Error('bio_policy'),
            event: {
              notification: {
                type: 'error',
                code: 'bio_policy',
                message: 'Blocked by safety policy',
              },
              failed: {
                type: 'response.failed',
                sequence_number: 1,
                response: {
                  id: 'resp_policy',
                  object: 'response',
                  created_at: 1,
                  model: 'gpt-5',
                  status: 'failed',
                  output: [],
                  incomplete_details: null,
                  error: {
                    code: 'bio_policy',
                    message: 'Blocked by safety policy',
                  },
                },
              },
            },
          },
        },
      ],
      trip.events,
      services,
    );

    const refusalDelta = results.find(
      (item): item is { ok: true; value: Extract<AnthropicMessagesStreamEventEx, { type: 'message_delta' }> } =>
        item.ok && item.value.type === 'message_delta' && item.value.delta.stop_reason === 'refusal',
    );
    expect(refusalDelta).toBeDefined();
    const messageStop = results.find(item => item.ok && item.value.type === 'message_stop');
    expect(messageStop).toBeDefined();
    expect(results.some(item => !item.ok)).toBe(false);
  });

  test('propagates non-wire transport and schema-decode errors directly as terminal Err without synthetic EOF frames', async () => {
    const schemaErr: ProtocolStreamError<HttpStreamError> = {
      kind: 'protocol',
      cause: new Error('Invalid chunk schema'),
      event: { choices: 'not-an-array' },
    };
    expect(extractWireErrorEvents(schemaErr)).toEqual([]);

    const transportErr: ProtocolStreamError<HttpStreamError> = {
      kind: 'transport',
      cause: new Error('socket hang up'),
      message: 'socket hang up',
    };
    expect(extractWireErrorEvents(transportErr)).toEqual([]);

    const out = await runTranslatedStream<string, string>(
      [
        { ok: true, value: 'first' },
        { ok: false, error: transportErr },
      ],
      async function* (events) {
        for await (const event of events) {
          yield `ok:${event}`;
        }
        yield 'synthetic-eof';
      },
    );

    expect(out).toEqual([
      { ok: true, value: 'ok:first' },
      { ok: false, error: transportErr },
    ]);
  });
});
