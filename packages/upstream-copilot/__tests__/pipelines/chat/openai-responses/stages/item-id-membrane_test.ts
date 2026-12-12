import { describe, expect, test } from 'vitest';

import { unwrapCopilotItemId, wrapCopilotItemId } from '../../../../../src/pipelines/chat/openai-responses/lib/item-id-carrier.ts';
import { copilotOpenAIResponsesItemIdMembraneStage } from '../../../../../src/pipelines/chat/openai-responses/stages/item-id-membrane.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import {
  compose,
  createStream,
  defineTerminal,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  OPERATION_RESPONSE,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

describe('Copilot OpenAI Responses item-id-membrane stage', () => {
  test('restores input ids on request and normalizes output stream ids on generate response', async () => {
    expect(copilotOpenAIResponsesItemIdMembraneStage.name).toBe('copilot:openai-responses:apply-item-id-membrane');

    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
    const pipeline = compose({
      name: 'test:responses-membrane',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        copilotOpenAIResponsesItemIdMembraneStage,
        defineTerminal({
          name: 'test:emit-responses',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload>(),
          },
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (req, scope) => {
            downstreamPayload = req.payload;
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
              yield ok({
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'reasoning', id: 'raw_rs_9', summary: [], encrypted_content: 'opaque-rs' },
              });
            })());
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
            };
          },
        }),
      ],
    });

    const events: OpenAIResponsesStreamEventEx[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        action: 'generate',
        payload: {
          input: [{
            type: 'reasoning',
            id: 'rs_public_1',
            summary: [],
            encrypted_content: wrapCopilotItemId('prior-rs', 'raw_rs_prior'),
          }],
        },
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

    const restored = downstreamPayload?.input[0];
    if (restored?.type !== 'reasoning') throw new Error('expected reasoning input');
    expect(restored.id).toBe('raw_rs_prior');
    expect(restored.encrypted_content).toBe('prior-rs');

    const added = events[0];
    if (added?.type !== 'response.output_item.added' || added.item.type !== 'reasoning' || typeof added.item.encrypted_content !== 'string') {
      throw new Error('expected normalized reasoning item');
    }
    expect(added.item.id).toMatch(/^rs_[0-9a-f]{32}$/);
    expect(unwrapCopilotItemId(added.item.encrypted_content)).toMatchObject({
      kind: 'owned',
      value: 'opaque-rs',
      id: 'raw_rs_9',
    });
  });

  test('restores input ids and wraps only compaction output ids on compact action', async () => {
    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
    const compactPipeline = compose({
      name: 'test:responses-compact-membrane',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        copilotOpenAIResponsesItemIdMembraneStage,
        defineTerminal({
          name: 'test:emit-compact',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload>(),
          },
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (req, scope) => {
            downstreamPayload = req.payload;
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
              yield ok({
                type: 'response.output_item.done',
                output_index: 0,
                item: { type: 'message', id: 'msg_retained', status: 'completed', role: 'assistant', content: [] },
              });
              yield ok({
                type: 'response.output_item.done',
                output_index: 1,
                item: { type: 'compaction', id: 'raw_cmp_new', encrypted_content: 'new-blob' },
              });
              yield ok({
                type: 'response.completed',
                response: {
                  id: 'resp_cmp',
                  object: 'response.compaction' as unknown as 'response',
                  status: 'completed',
                  model: 'gpt-5',
                  output: [
                    { type: 'message', id: 'msg_retained', status: 'completed', role: 'assistant', content: [] },
                    { type: 'compaction', id: 'raw_cmp_new', encrypted_content: 'new-blob' },
                  ],
                  error: null,
                  incomplete_details: null,
                },
              });
            })());
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
            };
          },
        }),
      ],
    });

    const events: OpenAIResponsesStreamEventEx[] = [];
    await runPipeline(
      compactPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        action: 'compact',
        payload: {
          input: [{
            type: 'compaction',
            id: 'cmp_public_old',
            encrypted_content: wrapCopilotItemId('old-blob', 'raw_cmp_old'),
          }],
        },
      },
      stubCopilotServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok compaction');
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) events.push(item.value);
          }
        },
      },
    );

    const restored = downstreamPayload?.input[0];
    if (!restored || !isOpenAIResponsesCompactionItem(restored)) throw new Error('expected compaction input');
    expect(restored.id).toBe('raw_cmp_old');
    expect(restored.encrypted_content).toBe('old-blob');

    const terminal = events.find(event => event.type === 'response.completed');
    if (terminal?.type !== 'response.completed') throw new Error('expected completed event');
    expect(terminal.response.output[0]?.id).toBe('msg_retained');
    const out = terminal.response.output[1];
    if (!out || !isOpenAIResponsesCompactionItem(out) || typeof out.encrypted_content !== 'string') {
      throw new Error('expected compaction output');
    }
    expect(out.id).toMatch(/^cmp_[0-9a-f]{32}$/);
    const done = events.find(event => event.type === 'response.output_item.done' && event.output_index === 1);
    if (done?.type !== 'response.output_item.done') throw new Error('expected compaction done event');
    expect(done.item.id).toBe(out.id);
    expect(unwrapCopilotItemId(out.encrypted_content)).toMatchObject({
      kind: 'owned',
      value: 'new-blob',
      id: 'raw_cmp_new',
    });
  });
});
