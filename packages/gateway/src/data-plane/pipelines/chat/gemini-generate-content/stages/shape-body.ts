import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  geminiGenerateContentGenerateTarget,
  shapeGeminiTranslatedPayload,
} from '../lib/shape.ts';
import {
  ok,
  required,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  upstreamOk,
  type UpstreamStreamError,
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
  source: Stream<GeminiGenerateContentStreamEvent, UpstreamStreamError>,
): Stream<GeminiGenerateContentStreamEvent, UpstreamStreamError> =>
  transformStream(scope, source, (reader, producer) => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, UpstreamStreamError>> {
    try {
      for await (const item of reader) {
        if (producer.disposeSignal.aborted) return;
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

export const shapeGeminiGenerateContentBodyStage = gatewayCoreSpaces.geminiGenerateContent.stage.step({
  name: 'gateway:gemini-generate-content:shape-body',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentGenerateTarget.pick(req.model.endpoints);
    if (targetApi === 'geminiGenerateContent') {
      return await scope.next(req);
    }

    const includeThoughts = req.payload.generationConfig?.thinkingConfig?.includeThoughts === true;
    const cleaned = shapeGeminiTranslatedPayload(req.payload);
    const res = await scope.next(cleaned === req.payload ? req : { ...req, payload: cleaned });

    if (!res.response.ok || includeThoughts) {
      return res;
    }

    const { head, value, usageModelKey } = res.response.value;
    return {
      ...res,
      response: upstreamOk(head, suppressThoughtPartsStream(scope, value), usageModelKey),
    };
  },
});
