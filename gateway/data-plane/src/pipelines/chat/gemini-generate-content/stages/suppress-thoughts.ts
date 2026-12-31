import {
  geminiGenerateContentTargetPicker,
  isGeminiOpenAIImageTarget,
} from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  transformStream,
} from '@floway-dev/pipeline';
import {
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Cross-protocol Gemini translation emits empty `{ text: '', thought: true }`
// placeholders when `includeThoughts !== true` so round-trip sidecars can carry
// hidden reasoning. Strip those thought parts on translated chat targets before
// downstream consumers observe the candidate parts.
export const suppressGeminiGenerateContentThoughtsStage = defineStep({
  name: 'gateway:gemini-generate-content:suppress-thoughts',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const targetApi = geminiGenerateContentTargetPicker.pick(req.model, req.payload);
    if (targetApi === 'geminiGenerateContent' || isGeminiOpenAIImageTarget(targetApi)) return res;

    const includeThoughts = req.payload.generationConfig?.thinkingConfig?.includeThoughts === true;
    if (includeThoughts) return res;

    const { head, body } = res.response.value;
    const suppressed = transformStream(scope, body, (event, ctrl) => {
      if (isGeminiGenerateContentErrorEvent(event)) {
        ctrl.emit(event);
        return;
      }
      const candidates = event.candidates?.flatMap(candidate => {
        if (candidate.content?.parts === undefined) return [candidate];
        const parts = candidate.content.parts.filter(part => part.thought !== true);
        if (parts.length === 0 && candidate.finishReason === undefined) return [];
        return [{ ...candidate, content: { ...candidate.content, parts } }];
      });
      if (
        (candidates?.length ?? 0) > 0
        || event.usageMetadata !== undefined
        || event.modelVersion !== undefined
        || event.responseId !== undefined
        || event.promptFeedback !== undefined
        || event.modelStatus !== undefined
      ) {
        ctrl.emit(candidates === undefined ? event : { ...event, candidates });
      }
    });
    return {
      ...res,
      response: operationOk(head, suppressed),
    };
  },
});
