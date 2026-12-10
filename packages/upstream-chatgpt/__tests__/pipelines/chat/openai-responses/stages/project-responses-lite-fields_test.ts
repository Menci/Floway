import { describe, expect, test } from 'vitest';

import { chatgptOpenAIResponsesProjectResponsesLiteFieldsStage } from '../../../../../src/pipelines/chat/openai-responses/stages/project-responses-lite-fields.ts';
import {
  carryResources,
  compose,
  createStream,
  defineTerminal,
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
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  upstreamBaseSpace,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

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

const makeStreamPipeline = () =>
  compose({
    name: 'test:chatgpt-project-lite-fields',
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
    request: { model: required, payload: required },
    response: { response: required },
    stages: [
      chatgptOpenAIResponsesProjectResponsesLiteFieldsStage,
      defineTerminal({
        name: 'test:emit-responses',
        response: {
          response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
        },
        execute: async (_req, scope) => {
          const stream = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(
            scope,
            () => (async function* () {
              yield ok({ type: 'response.completed', response: baseResult });
            })(),
          );
          return { response: carryResources(ok(stream), stream) };
        },
      }),
    ],
  });

describe('chatgptOpenAIResponsesProjectResponsesLiteFieldsStage', () => {
  test('restores moved Lite top-level tools and instructions onto stream response snapshots', async () => {
    const tool: OpenAIResponsesTool = {
      type: 'function',
      name: 'lookup',
      parameters: { type: 'object' },
    };
    const observed: OpenAIResponsesStreamEventEx[] = [];

    await runPipeline(
      makeStreamPipeline(),
      {
        model: liteModel,
        payload: {
          input: [],
          instructions: 'Base instructions',
          tools: [tool],
          stream: true,
        },
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (res.response.ok) {
            for await (const item of host.open(res.response.value)) {
              if (item.ok) observed.push(item.value);
            }
          }
        },
      },
    );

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

    await runPipeline(
      makeStreamPipeline(),
      {
        model: standardModel,
        payload: {
          input: [],
          instructions: 'Standard instructions',
          stream: true,
        },
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const item of host.open(res.response.value)) {
              if (item.ok) observed.push(item.value);
            }
          }
        },
      },
    );

    expect(observed).toEqual([{ type: 'response.completed', response: baseResult }]);

    const errorPipeline = compose({
      name: 'test:chatgpt-project-lite-fields-error',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
      request: { model: required, payload: required },
      response: { response: required },
      stages: [
        chatgptOpenAIResponsesProjectResponsesLiteFieldsStage,
        defineTerminal({
          name: 'test:emit-error',
          response: {
            response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
          },
          execute: async () => ({
            response: err({
              kind: 'protocol' as const,
              error: { error: { type: 'server_error', message: 'boom' } },
            }),
          }),
        }),
      ],
    });

    const errorOutcome = await runPipeline(
      errorPipeline,
      {
        model: liteModel,
        payload: {
          input: [],
          instructions: 'Base',
          stream: true,
        },
      },
      stubUpstreamServices(),
    );
    expect(errorOutcome.response.response.ok).toBe(false);
  });
});
