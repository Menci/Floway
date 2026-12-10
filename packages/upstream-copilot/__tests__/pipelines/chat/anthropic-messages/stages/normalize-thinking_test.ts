import { describe, expect, test } from 'vitest';

import { copilotAnthropicMessagesNormalizeThinkingStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/normalize-thinking.ts';
import {
  carryResources,
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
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

describe('copilotAnthropicMessagesNormalizeThinkingStage', () => {
  test('promotes thinking display to summarized on request and omits thinking deltas while preserving signatures on response', async () => {
    expect(copilotAnthropicMessagesNormalizeThinkingStage.name).toBe('copilot:anthropic-messages:normalize-thinking');

    let downstreamPayload: AnthropicMessagesPayload | undefined;
    const pipeline = compose({
      name: 'test:normalize-thinking',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        copilotAnthropicMessagesNormalizeThinkingStage,
        defineTerminal({
          name: 'test:emit-thinking',
          request: {
            payload: required<AnthropicMessagesPayload>(),
          },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
          },
          execute: async (req, scope) => {
            downstreamPayload = req.payload;
            const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
              yield ok({
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: 'prefix', signature: '' },
              });
              yield ok({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: 'hidden' },
              });
              yield ok({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'signature_delta', signature: 'sig_1' },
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

    const events: AnthropicMessagesStreamEventEx[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel({ upstreamModelId: 'claude-opus-4.7' }),
        payload: {
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
          thinking: { type: 'adaptive' },
        },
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

    expect(downstreamPayload?.thinking && 'display' in downstreamPayload.thinking ? downstreamPayload.thinking.display : undefined).toBe('summarized');
    expect(events).toEqual([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_1' } },
    ]);
  });
});
