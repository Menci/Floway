import { describe, expect, test } from 'vitest';

import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';
import { copilotOpenAIResponsesGuardWhitespaceStage } from '../../../../../src/pipelines/chat/openai-responses/stages/guard-whitespace.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import {
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  OPERATION_RESPONSE,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('copilotOpenAIResponsesGuardWhitespaceStage', () => {
  test('emits in-band api_error event and stops stream when function_call_arguments delta exceeds whitespace threshold', async () => {
    expect(copilotOpenAIResponsesGuardWhitespaceStage.name).toBe('copilot:openai-responses:guard-whitespace');

    const pipeline = compose({
      name: 'test:responses-guard-ws',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        copilotOpenAIResponsesGuardWhitespaceStage,
        defineTerminal({
          name: 'test:emit-overflow',
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
              yield ok({
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                item_id: 'fc_1',
                delta: '\t'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1),
              });
              yield ok({
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                item_id: 'fc_1',
                delta: 'trailing',
              });
            })());
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
            };
          },
        }),
      ],
    });

    const observed: Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        action: 'generate',
        payload: { input: [] },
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
    expect(observed[0]).toEqual(ok({
      type: 'error',
      code: 'api_error',
      message: 'Tool call arguments contained excessive whitespace, indicating a degenerate response.',
    }));
  });
});
