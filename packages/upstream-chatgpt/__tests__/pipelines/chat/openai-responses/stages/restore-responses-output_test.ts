import { describe, expect, test } from 'vitest';

import { chatgptRestoreResponsesOutputStage } from '../../../../../src/pipelines/chat/openai-responses/stages/restore-responses-output.ts';
import {
  carryResources,
  createStream,
  err,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  OpenAIResponsesCompactionItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  runStepStageContract,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import { upstreamOpSpaces, type UpstreamStreamError } from '@floway-dev/upstream';

const responseSpec = {
  response: required,
} as const;

describe('chatgptRestoreResponsesOutputStage', () => {
  test('restores omitted closed output items onto terminal response snapshots', async () => {
    const item: OpenAIResponsesCompactionItemEx = {
      type: 'compaction',
      id: 'cmp_1',
      encrypted_content: 'BLOB',
    };
    const terminal: OpenAIResponsesResultEx = {
      id: 'resp_1',
      object: 'response',
      model: 'gpt-5.4',
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
    };
    const observed: OpenAIResponsesStreamEventEx[] = [];

    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: chatgptRestoreResponsesOutputStage,
      requestSpec: {},
      responseSpec,
      childRequestSpec: {},
      childResponseSpec: responseSpec,
      request: {},
      services: stubUpstreamServices(),
      next: async (_childReq, childScope) => {
        const stream = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(
          childScope,
          () => (async function* () {
            yield ok({ type: 'response.output_item.added', output_index: 0, item });
            yield ok({ type: 'response.output_item.done', output_index: 0, item });
            yield ok({ type: 'response.completed', response: terminal });
          })(),
        );
        return { response: carryResources(ok(stream), stream) };
      },
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const chunk of host.open(res.response.value)) {
            if (chunk.ok) observed.push(chunk.value);
          }
        }
      },
    });

    expect(observed[2]).toEqual({
      type: 'response.completed',
      response: { ...terminal, output: [item] },
    });
  });

  test('passes through error responses untouched', async () => {
    const outcome = await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: chatgptRestoreResponsesOutputStage,
      requestSpec: {},
      responseSpec,
      childRequestSpec: {},
      childResponseSpec: responseSpec,
      request: {},
      services: stubUpstreamServices(),
      next: async () => ({
        response: err({
          kind: 'protocol' as const,
          error: { error: { type: 'server_error', message: 'fail' } },
        }),
      }),
    });

    expect(outcome.response.response.ok).toBe(false);
  });
});
