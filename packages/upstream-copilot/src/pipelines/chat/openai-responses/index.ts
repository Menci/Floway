import { COMPACTION_TRIGGER } from '../../../compaction.ts';
import { composeCopilotBespokePipeline } from '../../dispatch.ts';
import { abortOnToolArgumentWhitespaceStage } from './stages/abort-on-tool-argument-whitespace.ts';
import { createCompressImagesStage } from './stages/compress-images.ts';
import { createFillEmptyNamespaceDescriptionsStage } from './stages/fill-empty-namespace-descriptions.ts';
import { createMapItemIdsStage } from './stages/map-item-ids.ts';
import { reshapeCompactionResponseStage } from './stages/reshape-compaction-response.ts';
import { createSelectVariantStage } from './stages/select-variant.ts';
import { createSetInitiatorHeaderStage } from './stages/set-initiator-header.ts';
import { createSetVisionHeaderStage } from './stages/set-vision-header.ts';
import { createStripImageGenerationStage } from './stages/strip-image-generation.ts';
import { createStripServiceTierStage } from './stages/strip-service-tier.ts';

// Order matters: variant selection runs before strip-service-tier consumes the
// tier hint; payload-mutating stages run before header stages so header
// derivation sees the final outgoing payload; response stages wrap the result.
export const copilotOpenAIResponsesPipeline = composeCopilotBespokePipeline({
  op: 'openaiResponses',
  name: 'copilot:openai-responses',
  before: [
    createSelectVariantStage('openaiResponses'),
    createCompressImagesStage('openaiResponses'),
    createFillEmptyNamespaceDescriptionsStage('openaiResponses'),
    createStripServiceTierStage('openaiResponses'),
    createStripImageGenerationStage('openaiResponses'),
    createMapItemIdsStage('openaiResponses'),
    abortOnToolArgumentWhitespaceStage,
    createSetVisionHeaderStage('openaiResponses'),
    createSetInitiatorHeaderStage('openaiResponses'),
  ],
  buildRequest: ({ payload, rawModelId }) => ({
    path: '/responses',
    body: { kind: 'json', value: { ...payload, model: rawModelId, stream: true } },
  }),
});

// Copilot has no native /v1/responses/compact, so compaction drives /responses
// with stream:false + a compaction_trigger input item and reshapes the envelope
// via `compactionResponse`. Every request/header workaround plus item-id
// mapping applies identically.
export const copilotOpenAIResponsesCompactPipeline = composeCopilotBespokePipeline({
  op: 'openaiResponsesCompact',
  name: 'copilot:openai-responses-compact',
  before: [
    createSelectVariantStage('openaiResponsesCompact'),
    createCompressImagesStage('openaiResponsesCompact'),
    createFillEmptyNamespaceDescriptionsStage('openaiResponsesCompact'),
    createStripServiceTierStage('openaiResponsesCompact'),
    createStripImageGenerationStage('openaiResponsesCompact'),
    createMapItemIdsStage('openaiResponsesCompact'),
    reshapeCompactionResponseStage,
    createSetVisionHeaderStage('openaiResponsesCompact'),
    createSetInitiatorHeaderStage('openaiResponsesCompact'),
  ],
  buildRequest: ({ payload, rawModelId }) => ({
    path: '/responses',
    body: {
      kind: 'json',
      value: {
        ...payload,
        input: [...payload.input, COMPACTION_TRIGGER],
        stream: false,
        model: rawModelId,
      },
    },
  }),
});
