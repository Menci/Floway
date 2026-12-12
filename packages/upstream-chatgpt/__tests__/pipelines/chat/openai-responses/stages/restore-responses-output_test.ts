import { describe, expect, test } from 'vitest';

import { chatgptOpenAIResponsesRestoreResponsesOutputStage } from '../../../../../src/pipelines/chat/openai-responses/stages/restore-responses-output.ts';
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
  OpenAIResponsesCompactionItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { runPipeline } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

describe('chatgptOpenAIResponsesRestoreResponsesOutputStage', () => {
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

    const pipeline = compose({
      name: 'test:chatgpt-restore-responses-output',
      spaces: [protocolOpSpaces.openaiResponses],
      request: { action: required },
      response: { response: required },
      stages: [
        chatgptOpenAIResponsesRestoreResponsesOutputStage,
        defineTerminal({
          name: 'test:emit-responses',
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(
              scope,
              () => (async function* () {
                yield ok({ type: 'response.output_item.added', output_index: 0, item });
                yield ok({ type: 'response.output_item.done', output_index: 0, item });
                yield ok({ type: 'response.completed', response: terminal });
              })(),
            );
            return { response: operationOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    });

    await runPipeline(pipeline, { action: 'generate' }, undefined, {
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const chunk of host.open(res.response.value.body)) {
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

  test('passes through error responses and compact action untouched', async () => {
    const pipeline = compose({
      name: 'test:chatgpt-restore-responses-output-error',
      spaces: [protocolOpSpaces.openaiResponses],
      request: { action: required },
      response: { response: required },
      stages: [
        chatgptOpenAIResponsesRestoreResponsesOutputStage,
        defineTerminal({
          name: 'test:emit-error',
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async () => ({
            response: err({
              kind: 'protocol' as const,
              head: { status: 500, headers: [] },
              error: { error: { type: 'server_error', message: 'fail' } },
            }),
          }),
        }),
      ],
    });

    const outcome = await runPipeline(pipeline, { action: 'generate' }, undefined);
    expect(outcome.response.response.ok).toBe(false);
  });
});
