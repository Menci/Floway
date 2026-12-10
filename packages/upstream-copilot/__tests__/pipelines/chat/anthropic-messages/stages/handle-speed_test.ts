import { describe, expect, test } from 'vitest';

import { copilotAnthropicMessagesHandleSpeedStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/handle-speed.ts';
import {
  carryResources,
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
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
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

describe('copilotAnthropicMessagesHandleSpeedStage', () => {
  test('validates Fast Mode, stamps usage.speed on message_start, and rejects unsupported models with HTTP 400', async () => {
    expect(copilotAnthropicMessagesHandleSpeedStage.name).toBe('copilot:anthropic-messages:handle-speed');

    let observedSpeed: unknown;
    const pipeline = compose({
      name: 'test:handle-speed',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        copilotAnthropicMessagesHandleSpeedStage,
        defineTerminal({
          name: 'test:emit-messages',
          request: {
            payload: required<AnthropicMessagesPayload>(),
          },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
          },
          execute: async (req, scope) => {
            observedSpeed = req.payload.speed;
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
                  model: 'claude-opus-4.7-fast',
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

    const fastModel = stubUpstreamModel({
      id: 'claude-opus-4-7',
      upstreamModelId: 'claude-opus-4-7',
      upstreamData: {
        rawModels: [
          { id: 'claude-opus-4.7', supported_endpoints: ['/v1/messages'] },
          { id: 'claude-opus-4.7-fast', supported_endpoints: ['/v1/messages'] },
        ],
      },
    });
    const events: AnthropicMessagesStreamEventEx[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: fastModel,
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

    expect(observedSpeed).toBe('fast');
    const start = events[0];
    if (start?.type !== 'message_start') throw new Error('expected message_start');
    expect(start.message.usage.speed).toBe('fast');

    // Unsupported Fast Mode short-circuits with HTTP 400 protocol error.
    const standardOnly = stubUpstreamModel({
      id: 'claude-haiku-4-5',
      upstreamModelId: 'claude-haiku-4-5',
      upstreamData: {
        rawModels: [{ id: 'claude-haiku-4.5', supported_endpoints: ['/v1/messages'] }],
      },
    });
    const rejected = await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: standardOnly,
        payload: { max_tokens: 16, messages: [], speed: 'fast' },
        anthropicBeta: [],
      },
      stubUpstreamServices(),
    );
    expect(rejected.response['outbound.http.head']).toEqual(ok({ status: 400, headers: [] }));
    expect(rejected.response.response).toEqual({
      ok: false,
      error: {
        kind: 'protocol',
        error: {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: "'claude-haiku-4-5' does not support the `speed` parameter.",
          },
        },
      },
    });
  });
});
