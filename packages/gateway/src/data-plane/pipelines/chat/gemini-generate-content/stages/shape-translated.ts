import {
  geminiGenerateContentGenerateTargetPicker,
  shapeGeminiTranslatedPayload,
} from '../lib/shape.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentPayloadEx,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  UpstreamModel,
  ProtocolOperationError,
  ProtocolResponse,
  OperationStreamError,
} from '@floway-dev/upstream';

const hasEventPayload = (event: GeminiGenerateContentStreamEvent): boolean => {
  if (isGeminiGenerateContentErrorEvent(event)) return true;
  return (event.candidates?.length ?? 0) > 0
    || event.usageMetadata !== undefined
    || event.modelVersion !== undefined
    || event.responseId !== undefined
    || event.promptFeedback !== undefined
    || event.modelStatus !== undefined;
};

export const suppressThoughtPartsStream = <S>(
  scope: StageScope<S>,
  source: Stream<GeminiGenerateContentStreamEvent, OperationStreamError>,
): Stream<GeminiGenerateContentStreamEvent, OperationStreamError> =>
  transformStream(scope, source, reader => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        if (isGeminiGenerateContentErrorEvent(item.value)) {
          yield item;
          continue;
        }

        const candidates = item.value.candidates?.flatMap(candidate => {
          if (candidate.content?.parts === undefined) return [candidate];
          const parts = candidate.content.parts.filter(part => part.thought !== true);
          if (parts.length === 0 && candidate.finishReason === undefined) return [];
          return [{ ...candidate, content: { ...candidate.content, parts } }];
        });

        const nextEvent: GeminiGenerateContentStreamEvent = {
          ...item.value,
          ...(candidates !== undefined ? { candidates } : {}),
        };
        if (hasEventPayload(nextEvent)) yield ok(nextEvent);
      }
    } finally {
      reader.discard();
    }
  })());

export const shapeGeminiGenerateContentTranslatedStage = defineStep({
  name: 'gateway:gemini-generate-content:shape-translated',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<GeminiGenerateContentPayloadEx>(),
    },
    provides: {
      payload: required<GeminiGenerateContentPayloadEx>(),
    },
  },
  response: {
    needs: {
      response: required<Result<ProtocolResponse<'geminiGenerateContent'>, ProtocolOperationError<'geminiGenerateContent'>>>(),
    },
    provides: {
      response: required<Result<ProtocolResponse<'geminiGenerateContent'>, ProtocolOperationError<'geminiGenerateContent'>>>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentGenerateTargetPicker.pick(req.model.endpoints);
    if (targetApi === 'geminiGenerateContent') {
      return await scope.next(req);
    }

    const includeThoughts = req.payload.generationConfig?.thinkingConfig?.includeThoughts === true;
    const cleaned = shapeGeminiTranslatedPayload(req.payload);
    const res = await scope.next(cleaned === req.payload ? req : { ...req, payload: cleaned });

    if (!res.response.ok || includeThoughts) {
      return res;
    }

    const suppressed = suppressThoughtPartsStream(scope, res.response.value);
    return {
      ...res,
      response: carryResources(ok(suppressed), suppressed),
    };
  },
});
