import { describe, expect, test } from 'vitest';

import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';
import { copilotOpenAIChatCompletionsGuardWhitespaceStage } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/guard-whitespace.ts';
import {
  carryResources,
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

describe('copilotOpenAIChatCompletionsGuardWhitespaceStage', () => {
  test('aborts stream with terminal incomplete Err when tool-call arguments exceed consecutive whitespace limit', async () => {
    expect(copilotOpenAIChatCompletionsGuardWhitespaceStage.name).toBe('copilot:openai-chat-completions:guard-whitespace');

    const pipeline = compose({
      name: 'test:chat-guard-ws',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        copilotOpenAIChatCompletionsGuardWhitespaceStage,
        defineTerminal({
          name: 'test:emit-overflow',
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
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
              'outbound.http.head': ok({ status: 200, headers: [] }),
              response: carryResources(ok(stream), stream),
            };
          },
        }),
      ],
    });

    const observed: Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: { messages: [] },
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const item of host.open(res.response.value)) observed.push(item);
        },
      },
    );

    expect(observed).toHaveLength(1);
    expect(observed[0]?.ok).toBe(false);
    if (observed[0] && !observed[0].ok) {
      expect(observed[0].error.kind).toBe('incomplete');
    }
  });
});
