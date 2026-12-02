import { abortOnResponsesToolArgumentWhitespaceStage } from './stages/abort-on-tool-argument-whitespace.ts';
import { createOpenAIResponsesCompressImagesStage } from './stages/compress-images.ts';
import { createOpenAIResponsesItemIdMembraneStage } from './stages/item-id-membrane.ts';
import { createOpenAIResponsesShapeStage } from './stages/shape-request.ts';
import { COMPACTION_TRIGGER, compactionResponse } from '../../../compaction.ts';
import { copilotOperationFacts } from '../../common/facts.ts';
import { copilotBaseHeadersStage } from '../../common/stages/base-headers.ts';
import { createCopilotShapedDialStage } from '../../common/stages/shaped-dial.ts';
import {
  decodeOpenAIResponsesCompactionResult,
  isOpenAIResponsesCompactionItem,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  decodeJsonBody,
  encodeJsonBody,
  httpTerminal,
  upstreamEntrySlots,
  upstreamExitSlots,
  type UpstreamPipeline,
} from '@floway-dev/upstream';

const dialOpenAIResponsesStage = createCopilotShapedDialStage<'openaiResponses'>({
  name: 'copilot:openai-responses:dial',
  op: 'openaiResponses',
  prepare: facts => {
    const { model: _ignored, ...wireBody } = facts.payload;
    return {
      ok: true,
      value: {
        path: '/responses',
        headers: facts['http.headers'],
        contentType: 'application/json',
        body: encodeJsonBody({ ...wireBody, stream: true, model: facts['copilot.rawModelId'] }),
        usageModelKey: facts['copilot.rawModelId'],
      },
    };
  },
});

// Copilot has no native /responses/compact endpoint; drive /responses with
// stream:false + COMPACTION_TRIGGER and reshape the returned ResponseResource
// into the `response.compaction` envelope.
const dialOpenAIResponsesCompactStage = createCopilotShapedDialStage<'openaiResponsesCompact'>({
  name: 'copilot:openai-responses-compact:dial',
  op: 'openaiResponsesCompact',
  prepare: facts => {
    const { model: _ignored, ...wireBody } = facts.payload;
    const input = wireBody.input;
    const triggered = {
      ...wireBody,
      input: [...input, COMPACTION_TRIGGER],
      stream: false,
      model: facts['copilot.rawModelId'],
    };
    return {
      ok: true,
      value: {
        path: '/responses',
        headers: facts['http.headers'],
        contentType: 'application/json',
        body: encodeJsonBody(triggered),
        usageModelKey: facts['copilot.rawModelId'],
        parse: {
          decodeScalar: decodeJsonBody('OpenAI Responses compaction', parsed => {
            const decoded = decodeOpenAIResponsesCompactionResult(parsed);
            if (!decoded.ok) return decoded;
            if (!decoded.value.output.some(isOpenAIResponsesCompactionItem)) {
              return { ok: false, error: "Copilot's compaction trigger turn returned no compaction output item" };
            }
            return {
              ok: true,
              value: compactionResponse(input, decoded.value as unknown as OpenAIResponsesResultEx),
            };
          }),
        },
      },
    };
  },
});

export const copilotOpenAIResponsesPipeline: UpstreamPipeline<'openaiResponses'> =
  copilotOperationFacts<'openaiResponses'>().compose('copilot:openai-responses', {
    entry: upstreamEntrySlots<'openaiResponses'>(),
    exit: upstreamExitSlots<'openaiResponses'>(),
    stages: [
      copilotBaseHeadersStage,
      createOpenAIResponsesShapeStage('openaiResponses'),
      createOpenAIResponsesCompressImagesStage<'openaiResponses'>(),
      createOpenAIResponsesItemIdMembraneStage('openaiResponses'),
      abortOnResponsesToolArgumentWhitespaceStage,
      dialOpenAIResponsesStage,
    ],
    ending: httpTerminal,
  });

export const copilotOpenAIResponsesCompactPipeline: UpstreamPipeline<'openaiResponsesCompact'> =
  copilotOperationFacts<'openaiResponsesCompact'>().compose('copilot:openai-responses-compact', {
    entry: upstreamEntrySlots<'openaiResponsesCompact'>(),
    exit: upstreamExitSlots<'openaiResponsesCompact'>(),
    stages: [
      copilotBaseHeadersStage,
      createOpenAIResponsesShapeStage('openaiResponsesCompact'),
      createOpenAIResponsesCompressImagesStage<'openaiResponsesCompact'>('copilot:openai-responses-compact:compress-images'),
      createOpenAIResponsesItemIdMembraneStage('openaiResponsesCompact'),
      dialOpenAIResponsesCompactStage,
    ],
    ending: httpTerminal,
  });
