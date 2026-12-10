import { describe, expect, test } from 'vitest';

import { unwrapCopilotItemId, wrapCopilotItemId } from '../../../../../src/pipelines/chat/openai-responses/lib/item-id-carrier.ts';
import {
  copilotOpenAIResponsesCompactItemIdMembraneStage,
  copilotOpenAIResponsesItemIdMembraneStage,
} from '../../../../../src/pipelines/chat/openai-responses/stages/item-id-membrane.ts';
import {
  carryResources,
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

describe('Copilot OpenAI Responses item-id-membrane stages', () => {
  test('copilotOpenAIResponsesItemIdMembraneStage restores input ids on request and normalizes output stream ids on response', async () => {
    expect(copilotOpenAIResponsesItemIdMembraneStage.name).toBe('copilot:openai-responses:apply-item-id-membrane');

    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
    const pipeline = compose({
      name: 'test:responses-membrane',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        copilotOpenAIResponsesItemIdMembraneStage,
        defineTerminal({
          name: 'test:emit-responses',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload>(),
          },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
          },
          execute: async (req, scope) => {
            downstreamPayload = req.payload;
            const stream = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
              yield ok({
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'reasoning', id: 'raw_rs_9', summary: [], encrypted_content: 'opaque-rs' },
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

    const events: OpenAIResponsesStreamEventEx[] = [];
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: {
          input: [{
            type: 'reasoning',
            id: 'rs_public_1',
            summary: [],
            encrypted_content: wrapCopilotItemId('prior-rs', 'raw_rs_prior'),
          }],
        },
      },
      stubUpstreamServices(),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok stream');
          for await (const item of host.open(res.response.value)) {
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

  test('copilotOpenAIResponsesCompactItemIdMembraneStage restores input ids and wraps compaction output ids', async () => {
    expect(copilotOpenAIResponsesCompactItemIdMembraneStage.name).toBe('copilot:openai-responses-compact:apply-item-id-membrane');

    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;
    const compactPipeline = compose({
      name: 'test:responses-compact-membrane',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponsesCompact],
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        copilotOpenAIResponsesCompactItemIdMembraneStage,
        defineTerminal({
          name: 'test:emit-compact',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload>(),
          },
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
          },
          execute: async req => {
            downstreamPayload = req.payload;
            return {
              'outbound.http.head': ok({ status: 200, headers: [] }),
              response: ok({
                id: 'resp_cmp',
                object: 'response.compaction' as const,
                created_at: 1,
                output: [{ type: 'compaction' as const, id: 'raw_cmp_new', encrypted_content: 'new-blob' }],
              }),
            };
          },
        }),
      ],
    });

    const result = await runPipeline(
      compactPipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: {
          input: [{
            type: 'compaction',
            id: 'cmp_public_old',
            encrypted_content: wrapCopilotItemId('old-blob', 'raw_cmp_old'),
          }],
        },
      },
      stubUpstreamServices(),
    );

    const restored = downstreamPayload?.input[0];
    if (!restored || !isOpenAIResponsesCompactionItem(restored)) throw new Error('expected compaction input');
    expect(restored.id).toBe('raw_cmp_old');
    expect(restored.encrypted_content).toBe('old-blob');

    if (!result.response.response.ok) throw new Error('expected ok compaction');
    const out = result.response.response.value.output[0];
    if (!out || !isOpenAIResponsesCompactionItem(out) || typeof out.encrypted_content !== 'string') {
      throw new Error('expected compaction output');
    }
    expect(out.id).toMatch(/^cmp_[0-9a-f]{32}$/);
    expect(unwrapCopilotItemId(out.encrypted_content)).toMatchObject({
      kind: 'owned',
      value: 'new-blob',
      id: 'raw_cmp_new',
    });
  });
});
