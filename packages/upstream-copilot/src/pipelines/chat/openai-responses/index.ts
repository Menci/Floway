import { COMPACTION_TRIGGER, compactionResponse } from '../../../compaction.ts';
import { rawModelFor } from '../../../models.ts';
import { composeCopilotBespokePipeline, copilotOpSpaces } from '../../dispatch.ts';
import { abortOnToolArgumentWhitespaceStage } from './stages/abort-on-tool-argument-whitespace.ts';
import { createCompressImagesStage } from './stages/compress-images.ts';
import { createFillEmptyNamespaceDescriptionsStage } from './stages/fill-empty-namespace-descriptions.ts';
import { createItemIdMembraneStage } from './stages/item-id-membrane.ts';
import { createSetInitiatorHeaderStage } from './stages/set-initiator-header.ts';
import { createSetVisionHeaderStage } from './stages/set-vision-header.ts';
import { createStripImageGenerationStage } from './stages/strip-image-generation.ts';
import { createStripServiceTierStage } from './stages/strip-service-tier.ts';
import { optional, required } from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import {
  decodeOpenAIResponsesStream,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import { encodeJsonBody, textProtocolError } from '@floway-dev/upstream';

const openaiResponsesReasoningEffort = (body: CanonicalOpenAIResponsesPayload): string | undefined =>
  body.reasoning?.effort && body.reasoning.effort !== 'none' ? body.reasoning.effort : undefined;

const responsesSpace = copilotOpSpaces.openaiResponses;

const selectResponsesVariantStage = responsesSpace.stage.step({
  name: 'copilot:openai-responses:select-variant',
  request: {
    needs: { model: required, payload: required },
    provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
  },
  execute: async (req, scope) => {
    // `service_tier` naming the accelerated lane — `priority`, or its
    // post-rename synonym `fast` — picks the family's `-fast` raw variant.
    // Copilot rejects the field itself with HTTP 400 `unsupported_value`
    // (stripped downstream), so the raw id is the only way to reach the lane.
    // Unlike Anthropic Messages there is no hard pre-check: OpenAI declines an
    // unavailable Fast mode silently and reports the tier it actually served,
    // and Copilot does the same.
    // https://github.com/openai/codex/issues/32191
    // https://learn.microsoft.com/en-sg/answers/questions/5921564/we-send-service-tier-priority-on-a-gpt-4-1-mini-gl
    const rawModel = rawModelFor(req.model, 'openaiResponses', {
      reasoningEffort: openaiResponsesReasoningEffort(req.payload),
      fast: isFastServiceTier(req.payload.service_tier),
    });

    return await scope.next({
      ...req,
      'copilot.rawModelId': rawModel.id,
      'copilot.headers': [],
    });
  },
});

const compactSpace = copilotOpSpaces.openaiResponsesCompact;

const selectCompactVariantStage = compactSpace.stage.step({
  name: 'copilot:openai-responses-compact:select-variant',
  request: {
    needs: { model: required, payload: required },
    provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
  },
  execute: async (req, scope) => {
    const rawModel = rawModelFor(req.model, 'openaiResponses', {
      fast: isFastServiceTier(req.payload.service_tier),
    });

    return await scope.next({
      ...req,
      'copilot.rawModelId': rawModel.id,
      'copilot.headers': [],
    });
  },
});

// Order matters: variant selection runs before strip-service-tier consumes the
// tier hint; payload-mutating stages run before header stages so header
// derivation sees the final outgoing payload; response stages wrap the result.
export const copilotOpenAIResponsesPipeline = composeCopilotBespokePipeline({
  op: 'openaiResponses',
  name: 'copilot:openai-responses',
  before: [
    selectResponsesVariantStage,
    createCompressImagesStage('openaiResponses'),
    createFillEmptyNamespaceDescriptionsStage('openaiResponses'),
    createStripServiceTierStage('openaiResponses'),
    createStripImageGenerationStage('openaiResponses'),
    createItemIdMembraneStage('openaiResponses'),
    abortOnToolArgumentWhitespaceStage,
    createSetVisionHeaderStage('openaiResponses'),
    createSetInitiatorHeaderStage('openaiResponses'),
  ],
  buildRequest: ({ payload, rawModelId }) => ({
    path: '/responses',
    contentType: 'application/json',
    body: encodeJsonBody({ ...payload, model: rawModelId, stream: true }),
  }),
  decode: (bytes, signal) => decodeOpenAIResponsesStream(bytes, { signal }),
});

const reshapeCopilotCompactionResponseStage = compactSpace.stage.step({
  name: 'copilot:openai-responses-compact:reshape-response',
  request: {
    needs: { payload: required },
  },
  response: {
    needs: { outcome: required, usageModelKey: optional },
    consumes: ['usageModelKey'],
    provides: { outcome: required, usageModelKey: optional },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res.outcome.kind !== 'result') return res;
    const { usageModelKey, ...rest } = res;
    try {
      return {
        ...rest,
        ...(usageModelKey === undefined ? {} : { usageModelKey }),
        outcome: {
          kind: 'result',
          value: compactionResponse(
            req.payload.input,
            res.outcome.value as unknown as OpenAIResponsesResultEx,
          ),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...rest,
        outcome: {
          kind: 'error',
          error: textProtocolError(502, message, 'upstream'),
        },
      };
    }
  },
});

// Copilot has no native /v1/responses/compact, so compaction drives /responses
// with stream:false + a compaction_trigger input item and reshapes the envelope
// via `compactionResponse`. Every request/header workaround plus the item-id
// membrane applies identically.
export const copilotOpenAIResponsesCompactPipeline = composeCopilotBespokePipeline({
  op: 'openaiResponsesCompact',
  name: 'copilot:openai-responses-compact',
  before: [
    selectCompactVariantStage,
    createCompressImagesStage('openaiResponsesCompact'),
    createFillEmptyNamespaceDescriptionsStage('openaiResponsesCompact'),
    createStripServiceTierStage('openaiResponsesCompact'),
    createStripImageGenerationStage('openaiResponsesCompact'),
    createItemIdMembraneStage('openaiResponsesCompact'),
    reshapeCopilotCompactionResponseStage,
    createSetVisionHeaderStage('openaiResponsesCompact'),
    createSetInitiatorHeaderStage('openaiResponsesCompact'),
  ],
  buildRequest: ({ payload, rawModelId }) => ({
    path: '/responses',
    contentType: 'application/json',
    body: encodeJsonBody({
      ...payload,
      input: [...payload.input, COMPACTION_TRIGGER],
      stream: false,
      model: rawModelId,
    }),
  }),
});
