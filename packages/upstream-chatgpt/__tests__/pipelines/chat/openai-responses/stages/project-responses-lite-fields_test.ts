import { describe, expect, test } from 'vitest';

import { chatgptProjectResponsesLiteFieldsStage } from '../../../../../src/pipelines/chat/openai-responses/stages/project-responses-lite-fields.ts';
import {
  carryResources,
  createStream,
  err,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import { upstreamOpSpaces, type UpstreamStreamError } from '@floway-dev/upstream';

const standardModel = stubUpstreamModel({
  id: 'gpt-5.4',
  upstreamModelId: 'gpt-5.4',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: false },
});

const liteModel = stubUpstreamModel({
  id: 'gpt-5.4-lite',
  upstreamModelId: 'gpt-5.4-lite',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: true },
});

const requestSpec = {
  model: required,
  payload: required,
} as const;

const responseSpec = {
  response: required,
} as const;

const baseResult: OpenAIResponsesResultEx = {
  id: 'resp_1',
  object: 'response',
  model: 'gpt-5.4-lite',
  status: 'completed',
  output: [],
  error: null,
  incomplete_details: null,
  instructions: null,
  tools: [],
};

describe('chatgptProjectResponsesLiteFieldsStage', () => {
  test('restores moved Lite top-level tools and instructions onto stream response snapshots', async () => {
    const tool: OpenAIResponsesTool = {
      type: 'function',
      name: 'lookup',
      parameters: { type: 'object' },
    };
    const observed: OpenAIResponsesStreamEventEx[] = [];

    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: chatgptProjectResponsesLiteFieldsStage,
      requestSpec,
      responseSpec,
      childRequestSpec: requestSpec,
      childResponseSpec: responseSpec,
      request: {
        model: liteModel,
        payload: {
          input: [],
          instructions: 'Base instructions',
          tools: [tool],
          stream: true,
        },
      },
      services: stubUpstreamServices(),
      next: async (_childReq, childScope) => {
        const stream = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(
          childScope,
          () => (async function* () {
            yield ok({ type: 'response.completed', response: baseResult });
          })(),
        );
        return { response: carryResources(ok(stream), stream) };
      },
      onResponse: async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (res.response.ok) {
          for await (const item of host.open(res.response.value)) {
            if (item.ok) observed.push(item.value);
          }
        }
      },
    });

    expect(observed).toEqual([
      {
        type: 'response.completed',
        response: {
          ...baseResult,
          tools: [tool],
          instructions: 'Base instructions',
        },
      },
    ]);
  });

  test('passes through standard models and error responses untouched', async () => {
    const observed: OpenAIResponsesStreamEventEx[] = [];

    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: chatgptProjectResponsesLiteFieldsStage,
      requestSpec,
      responseSpec,
      childRequestSpec: requestSpec,
      childResponseSpec: responseSpec,
      request: {
        model: standardModel,
        payload: {
          input: [],
          instructions: 'Standard instructions',
          stream: true,
        },
      },
      services: stubUpstreamServices(),
      next: async (_childReq, childScope) => {
        const stream = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(
          childScope,
          () => (async function* () {
            yield ok({ type: 'response.completed', response: baseResult });
          })(),
        );
        return { response: carryResources(ok(stream), stream) };
      },
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const item of host.open(res.response.value)) {
            if (item.ok) observed.push(item.value);
          }
        }
      },
    });

    expect(observed).toEqual([{ type: 'response.completed', response: baseResult }]);

    const errorOutcome = await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: chatgptProjectResponsesLiteFieldsStage,
      requestSpec,
      responseSpec,
      childRequestSpec: requestSpec,
      childResponseSpec: responseSpec,
      request: {
        model: liteModel,
        payload: {
          input: [],
          instructions: 'Base',
          stream: true,
        },
      },
      services: stubUpstreamServices(),
      next: async () => ({
        response: err({
          kind: 'protocol' as const,
          error: { error: { type: 'server_error', message: 'boom' } },
        }),
      }),
    });
    expect(errorOutcome.response.response.ok).toBe(false);
  });
});
