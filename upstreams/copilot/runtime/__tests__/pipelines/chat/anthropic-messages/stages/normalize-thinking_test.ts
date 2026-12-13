import { describe, expect, test } from 'vitest';

import { copilotAnthropicMessagesNormalizeThinkingStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/normalize-thinking.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import {
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  OPERATION_RESPONSE,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('copilotAnthropicMessagesNormalizeThinkingStage', () => {
  test('promotes thinking display to summarized on request and omits thinking deltas while preserving signatures on response', async () => {
    expect(copilotAnthropicMessagesNormalizeThinkingStage.name).toBe('copilot:anthropic-messages:normalize-thinking');

    let downstreamPayload: AnthropicMessagesPayload<TextValue> | undefined;
    const pipeline = compose({
      name: 'test:normalize-thinking',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        copilotAnthropicMessagesNormalizeThinkingStage,
        defineTerminal({
          name: 'test:emit-thinking',
          request: {
            payload: required<AnthropicMessagesPayload<TextValue>>(),
          },
          response: {
            response: required<ProtocolOperationResult<'anthropicMessages'>>(),
          },
          execute: async (req, scope) => {
            downstreamPayload = req.payload;
            const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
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
              response: operationOk({ status: 200, headers: [] }, stream),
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
      stubCopilotServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const item of host.open(res.response.value.body)) {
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
