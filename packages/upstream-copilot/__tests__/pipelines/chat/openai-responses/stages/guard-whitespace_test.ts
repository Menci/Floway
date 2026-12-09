import { describe, expect, test } from 'vitest';

import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';
import { copilotOpenAIResponsesGuardWhitespaceStage } from '../../../../../src/pipelines/chat/openai-responses/stages/guard-whitespace.ts';
import { carryResources, createStream, ok, type Result } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

describe('copilotOpenAIResponsesGuardWhitespaceStage', () => {
  test('emits in-band api_error event and stops stream when function_call_arguments delta exceeds whitespace threshold', async () => {
    expect(copilotOpenAIResponsesGuardWhitespaceStage.name).toBe('copilot:openai-responses:guard-whitespace');

    const pipeline = upstreamOpSpaces.openaiResponses.compose('test:responses-guard-ws', {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        copilotOpenAIResponsesGuardWhitespaceStage,
        upstreamOpSpaces.openaiResponses.stage.terminal({
          name: 'test:emit-overflow',
          response: UPSTREAM_PIPELINE_RESPONSE,
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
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
              'outbound.http.head': ok({ status: 200, headers: [] }),
              response: carryResources(ok(stream), stream),
            };
          },
        }),
      ],
    });

    const observed: Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: { input: [] },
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
    expect(observed[0]).toEqual(ok({
      type: 'error',
      code: 'api_error',
      message: 'Tool call arguments contained excessive whitespace, indicating a degenerate response.',
    }));
  });
});
