import {
  geminiGenerateContentGenerateTargetPicker,
  shapeGeminiTranslatedPayload,
} from '../lib/shape.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentPayloadEx,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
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

const suppressThoughtPartsStream = <S>(
  scope: StageScope<S>,
  source: Stream<GeminiGenerateContentStreamEvent, OperationStreamError>,
): Stream<GeminiGenerateContentStreamEvent, OperationStreamError> =>
  createStream(scope, producer => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
    const reader = producer.open(source);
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
  })(), { moveResources: [source] });

export const adaptGeminiGenerateContentTranslatedStage = defineStep({
  name: 'gateway:gemini-generate-content:adapt-translated',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
    },
    provides: {
      payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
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

    const { head, body } = res.response.value;
    const suppressed = suppressThoughtPartsStream(scope, body);
    return {
      ...res,
      response: operationOk(head, suppressed),
    };
  },
});
