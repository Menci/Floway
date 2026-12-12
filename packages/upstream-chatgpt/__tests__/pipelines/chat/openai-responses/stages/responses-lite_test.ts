import { describe, expect, test } from 'vitest';

import { chatgptOpenAIResponsesLiteMembraneStage } from '../../../../../src/pipelines/chat/openai-responses/stages/responses-lite.ts';
import type { ChatGPTResponsesRequestContext } from '../../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptResponsesContextSpace } from '../../../../../src/pipelines/index.ts';
import {
  compose,
  createStream,
  defineTerminal,
  err,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import {
  runPipeline,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

const makeContext = (responsesLite: boolean): ChatGPTResponsesRequestContext => ({
  identity: {
    installationId: 'dev-1',
    sessionId: 'sess-1',
    threadId: 'thread-1',
    clientRequestId: 'req-1',
    turnId: 'turn-1',
    windowId: 'thread-1:0',
  },
  clientMetadata: {},
  clientTurnMetadata: null,
  responsesLite,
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

describe('chatgptOpenAIResponsesLiteMembraneStage', () => {
  test('encodes Lite request items and restores moved top-level tools and instructions onto stream response snapshots', async () => {
    expect(chatgptOpenAIResponsesLiteMembraneStage.name).toBe('chatgpt:openai-responses:apply-responses-lite');

    const tool: OpenAIResponsesTool = {
      type: 'function',
      name: 'lookup',
      parameters: { type: 'object' },
    };
    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
    const observed: OpenAIResponsesStreamEventEx[] = [];

    const pipeline = compose({
      name: 'test:chatgpt-lite-membrane',
      spaces: [protocolOpSpaces.openaiResponses, chatgptResponsesContextSpace],
      request: { payload: required, action: required, 'chatgpt.responsesContext': required },
      response: { response: required },
      stages: [
        chatgptOpenAIResponsesLiteMembraneStage,
        defineTerminal({
          name: 'test:emit-responses',
          request: { payload: required<CanonicalOpenAIResponsesPayload>() },
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (req, scope) => {
            downstreamPayload = req.payload;
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(
              scope,
              () => (async function* () {
                yield ok({ type: 'response.completed', response: baseResult });
              })(),
            );
            return { response: operationOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        payload: {
          input: [],
          instructions: 'Base instructions',
          tools: [tool],
          stream: true,
        },
        action: 'generate',
        'chatgpt.responsesContext': makeContext(true),
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (res.response.ok) {
            for await (const item of host.open(res.response.value.body)) {
              if (item.ok) observed.push(item.value);
            }
          }
        },
      },
    );

    expect(downstreamPayload?.tools).toBeUndefined();
    expect(downstreamPayload?.instructions).toBeUndefined();
    expect(downstreamPayload?.parallel_tool_calls).toBe(false);
    expect(downstreamPayload?.input[0]).toMatchObject({ type: 'additional_tools', role: 'developer' });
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

  test('passes through Standard models and error responses untouched', async () => {
    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
    const observed: OpenAIResponsesStreamEventEx[] = [];

    const pipeline = compose({
      name: 'test:chatgpt-lite-membrane-std',
      spaces: [protocolOpSpaces.openaiResponses, chatgptResponsesContextSpace],
      request: { payload: required, action: required, 'chatgpt.responsesContext': required },
      response: { response: required },
      stages: [
        chatgptOpenAIResponsesLiteMembraneStage,
        defineTerminal({
          name: 'test:emit-responses',
          request: { payload: required<CanonicalOpenAIResponsesPayload>() },
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (req, scope) => {
            downstreamPayload = req.payload;
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(
              scope,
              () => (async function* () {
                yield ok({ type: 'response.completed', response: baseResult });
              })(),
            );
            return { response: operationOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        payload: {
          input: [],
          instructions: 'Standard instructions',
          stream: true,
        },
        action: 'generate',
        'chatgpt.responsesContext': makeContext(false),
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const item of host.open(res.response.value.body)) {
              if (item.ok) observed.push(item.value);
            }
          }
        },
      },
    );

    expect(downstreamPayload?.instructions).toBe('Standard instructions');
    expect(observed).toEqual([{ type: 'response.completed', response: baseResult }]);

    const errorPipeline = compose({
      name: 'test:chatgpt-lite-membrane-error',
      spaces: [protocolOpSpaces.openaiResponses, chatgptResponsesContextSpace],
      request: { payload: required, action: required, 'chatgpt.responsesContext': required },
      response: { response: required },
      stages: [
        chatgptOpenAIResponsesLiteMembraneStage,
        defineTerminal({
          name: 'test:emit-error',
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async () => ({
            response: err({
              kind: 'protocol' as const,
              head: { status: 500, headers: [] },
              error: { error: { type: 'server_error', message: 'boom' } },
            }),
          }),
        }),
      ],
    });

    const errorOutcome = await runPipeline(
      errorPipeline,
      {
        payload: {
          input: [],
          instructions: 'Base',
          stream: true,
        },
        action: 'generate',
        'chatgpt.responsesContext': makeContext(true),
      },
      stubUpstreamServices(),
    );
    expect(errorOutcome.response.response.ok).toBe(false);
  });
  test('encodes Lite compact payloads without projecting moved fields onto compaction responses', async () => {
    let observedPayload: CanonicalOpenAIResponsesPayload | undefined;
    const observedEvents: OpenAIResponsesStreamEventEx[] = [];
    const pipeline = compose({
      name: 'test:chatgpt-compact-lite-membrane',
      spaces: [protocolOpSpaces.openaiResponses, chatgptResponsesContextSpace],
      request: { payload: required, action: required, 'chatgpt.responsesContext': required },
      response: { response: required },
      stages: [
        chatgptOpenAIResponsesLiteMembraneStage,
        defineTerminal({
          name: 'test:emit-compact',
          request: { payload: required<CanonicalOpenAIResponsesPayload>() },
          response: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
          execute: async (req, scope) => {
            observedPayload = req.payload;
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(
              scope,
              () => (async function* () {
                yield ok({ type: 'response.completed', response: baseResult });
              })(),
            );
            return { response: operationOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        payload: { input: [], instructions: 'Keep concise' },
        action: 'compact',
        'chatgpt.responsesContext': makeContext(true),
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const item of host.open(res.response.value.body)) {
              if (item.ok) observedEvents.push(item.value);
            }
          }
        },
      },
    );
    expect(observedPayload?.instructions).toBeUndefined();
    expect(observedPayload?.parallel_tool_calls).toBe(false);
    expect(observedPayload?.input[0]).toMatchObject({ type: 'additional_tools', role: 'developer' });
    expect(observedEvents).toEqual([{ type: 'response.completed', response: baseResult }]);

    await runPipeline(
      pipeline,
      {
        payload: { input: [], instructions: 'Keep concise' },
        action: 'compact',
        'chatgpt.responsesContext': makeContext(false),
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.body)) { /* drain */ }
          }
        },
      },
    );
    expect(observedPayload).toEqual({ input: [], instructions: 'Keep concise' });
  });
});
