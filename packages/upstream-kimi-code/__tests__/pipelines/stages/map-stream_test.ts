import { describe, expect, test } from 'vitest';

import {
  kimiCodeMapAnthropicMessagesStreamStage,
  kimiCodeMapOpenAIChatCompletionsStreamStage,
  kimiCodeMapOpenAIResponsesStreamStage,
} from '../../../src/pipelines/stages/map-stream.ts';
import { carryResources, compose, createStream, defineTerminal, ok, required, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

describe('Kimi Code map-stream stages', () => {
  test('kimiCodeMapOpenAIChatCompletionsStreamStage stamps selected tier on fast requests while preserving error events', async () => {
    expect(kimiCodeMapOpenAIChatCompletionsStreamStage.name).toBe('kimi-code:openai-chat-completions:map-stream');

    const pipeline = compose({
      name: 'test:kimi-chat-map-stream',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        kimiCodeMapOpenAIChatCompletionsStreamStage,
        defineTerminal({
          name: 'test:emit-chat',
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
              yield ok({
                id: 'turn',
                object: 'chat.completion.chunk',
                created: 1,
                model: 'k3.1-pro-highspeed',
                choices: [],
              });
              yield ok({
                error: { message: 'stream failure', type: 'server_error' },
              });
            })());
            return {
              'outbound.http.head': ok({ status: 200, headers: [] }),
              response: carryResources(ok(stream), stream),
            };
          },
        }),
      ],
    });

    const events: OpenAIChatCompletionsStreamEventEx[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: stubUpstreamModel({
          upstreamModelId: 'k3.1-pro-highspeed',
          upstreamData: { standardModelId: 'k3.1-pro', fastModelId: 'k3.1-pro-highspeed' },
        }),
        payload: { messages: [], service_tier: 'fast' },
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const item of host.open(res.response.value)) {
            if (item.ok) events.push(item.value);
          }
        },
      },
    );

    expect(events[0]).toMatchObject({ service_tier: 'priority' });
    expect(events[1]).toEqual({ error: { message: 'stream failure', type: 'server_error' } });
  });

  test('kimiCodeMapOpenAIResponsesStreamStage stamps default tier when fast request falls back to standard lane', async () => {
    expect(kimiCodeMapOpenAIResponsesStreamStage.name).toBe('kimi-code:openai-responses:map-stream');

    const pipeline = compose({
      name: 'test:kimi-responses-map-stream',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        kimiCodeMapOpenAIResponsesStreamStage,
        defineTerminal({
          name: 'test:emit-responses',
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
              yield ok({
                type: 'response.completed',
                sequence_number: 1,
                response: {
                  id: 'resp_1',
                  object: 'response',
                  status: 'completed',
                  model: 'k3',
                  output: [],
                  created_at: 1,
                  error: null,
                  incomplete_details: null,
                  instructions: null,
                  max_output_tokens: null,
                  parallel_tool_calls: false,
                  previous_response_id: null,
                  reasoning: null,
                  temperature: null,
                  text: {},
                  tool_choice: 'auto',
                  tools: [],
                  top_p: null,
                  truncation: null,
                  usage: null,
                  metadata: null,
                  output_text: '',
                },
              });
            })());
            return {
              'outbound.http.head': ok({ status: 200, headers: [] }),
              response: carryResources(ok(stream), stream),
            };
          },
        }),
      ],
    });

    const events: OpenAIResponsesStreamEventEx[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: stubUpstreamModel({
          upstreamModelId: 'k3',
          upstreamData: { standardModelId: 'k3' },
        }),
        payload: { input: [], service_tier: 'priority' },
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const item of host.open(res.response.value)) {
            if (item.ok) events.push(item.value);
          }
        },
      },
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ response: { service_tier: 'default' } });
  });

  test('kimiCodeMapAnthropicMessagesStreamStage stamps known speed on message_start only', async () => {
    expect(kimiCodeMapAnthropicMessagesStreamStage.name).toBe('kimi-code:anthropic-messages:map-stream');

    const pipeline = compose({
      name: 'test:kimi-anthropic-map-stream',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        kimiCodeMapAnthropicMessagesStreamStage,
        defineTerminal({
          name: 'test:emit-anthropic',
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
              yield ok({
                type: 'message_start',
                message: {
                  container: null,
                  diagnostics: null,
                  stop_details: null,
                  id: 'msg_1',
                  type: 'message',
                  role: 'assistant',
                  content: [],
                  model: 'k3.1-pro-highspeed',
                  stop_reason: null,
                  stop_sequence: null,
                  usage: {
                    cache_creation: null,
                    cache_creation_input_tokens: null,
                    cache_read_input_tokens: null,
                    inference_geo: null,
                    output_tokens_details: null,
                    server_tool_use: null,
                    service_tier: null,
                    input_tokens: 1,
                    output_tokens: 0,
                  },
                },
              });
              yield ok({ type: 'message_stop' });
            })());
            return {
              'outbound.http.head': ok({ status: 200, headers: [] }),
              response: carryResources(ok(stream), stream),
            };
          },
        }),
      ],
    });

    const events: AnthropicMessagesStreamEventEx[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'kimi-code' }),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [], speed: 'fast' },
        anthropicBeta: [],
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const item of host.open(res.response.value)) {
            if (item.ok) events.push(item.value);
          }
        },
      },
    );

    const start = events[0];
    if (start?.type !== 'message_start') throw new Error('expected message_start');
    expect(start.message.usage.speed).toBe('fast');
    expect(events[1]).toEqual({ type: 'message_stop' });
  });
});
