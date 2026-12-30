import { describe, expect, test } from 'vitest';

import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';
import { copilotOpenAIChatCompletionsGuardWhitespaceStage } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/guard-whitespace.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import {
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('copilotOpenAIChatCompletionsGuardWhitespaceStage', () => {
  test('aborts stream with terminal incomplete Err when tool-call arguments exceed consecutive whitespace limit', async () => {
    expect(copilotOpenAIChatCompletionsGuardWhitespaceStage.name).toBe('copilot:openai-chat-completions:guard-whitespace');

    const pipeline = compose({
      name: 'test:chat-guard-ws',
      spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        copilotOpenAIChatCompletionsGuardWhitespaceStage,
        defineTerminal({
          name: 'test:emit-overflow',
          response: {
            response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
              yield ok({
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'gpt-test',
                choices: [{
                  index: 0,
                  delta: { tool_calls: [{ index: 0, function: { arguments: '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1) } }] },
                  finish_reason: null,
                }],
              });
              yield ok({
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'gpt-test',
                choices: [{ index: 0, delta: { content: 'trailing' }, finish_reason: 'stop' }],
              });
            })());
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
            };
          },
        }),
      ],
    });

    const observed: Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: { messages: [] },
      },
      stubCopilotServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const item of host.open(res.response.value.body)) observed.push(item);
        },
      },
    );

    expect(observed).toHaveLength(1);
    expect(observed[0]?.ok).toBe(false);
    if (observed[0] && !observed[0].ok) {
      expect(observed[0].error.kind).toBe('incomplete');
    }
  });

  test('fails with RangeError when tool-call index is not a non-negative safe integer', async () => {
    const pipeline = compose({
      name: 'test:chat-guard-ws-bad-index',
      spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        copilotOpenAIChatCompletionsGuardWhitespaceStage,
        defineTerminal({
          name: 'test:emit-bad-index',
          response: {
            response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
              yield ok({
                id: 'chatcmpl_1',
                object: 'chat.completion.chunk',
                created: 0,
                model: 'gpt-test',
                choices: [{
                  index: 0,
                  delta: { tool_calls: [{ index: -1, function: { arguments: '{}' } }] },
                  finish_reason: null,
                }],
              });
            })());
            return { response: operationOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    });

    await expect(runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: { messages: [] },
      },
      stubCopilotServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const _item of host.open(res.response.value.body)) {
            // drain stream to surface validation error
          }
        },
      },
    )).rejects.toThrow(RangeError);
  });
});
