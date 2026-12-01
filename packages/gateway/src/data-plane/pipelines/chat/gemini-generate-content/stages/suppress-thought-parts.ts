import { chatFactsFor } from '../../common/facts.ts';
import { mapProtocolEvents } from '../../common/lib/stream-transform.ts';
import { required } from '@floway-dev/pipeline';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { ChatTargetApi, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

const hasEventPayload = (event: GeminiGenerateContentStreamEvent): boolean => {
  if ('error' in event) return true;
  return (event.candidates?.length ?? 0) > 0
    || event.usageMetadata !== undefined
    || event.modelVersion !== undefined
    || event.responseId !== undefined
    || event.turnToken !== undefined
    || event.promptFeedback !== undefined
    || event.modelStatus !== undefined;
};

const stripThoughtParts = (
  event: GeminiGenerateContentStreamEvent,
): GeminiGenerateContentStreamEvent | undefined => {
  if ('error' in event) return event;
  const candidates = event.candidates?.flatMap(candidate => {
    if (candidate.content?.parts === undefined) return [candidate];
    const parts = candidate.content.parts.filter(part => part.thought !== true);
    if (parts.length === 0 && candidate.finishReason === undefined) return [];
    return [{ ...candidate, content: { ...candidate.content, parts } }];
  });
  const next: GeminiGenerateContentStreamEvent = {
    ...event,
    ...(candidates !== undefined ? { candidates } : {}),
  };
  return hasEventPayload(next) ? next : undefined;
};

export const suppressGeminiGenerateContentThoughtParts = defineStage({
  name: 'geminiGenerateContent.suppress-thought-parts',
  through: {
    request: {
      needs: {
        payload: required<GeminiGenerateContentPayload>(),
        target: required<ChatTargetApi>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'geminiGenerateContent'>>() },
      provides: { outcome: required<UpstreamOutcome<'geminiGenerateContent'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (
      answer.outcome.kind !== 'stream'
      || facts.target === 'geminiGenerateContent'
      || facts.payload.generationConfig?.thinkingConfig?.includeThoughts === true
    ) {
      return answer;
    }

    const stream = scope.wrapStream(
      answer.outcome.stream,
      (source, producer) => mapProtocolEvents<GeminiGenerateContentStreamEvent, GeminiGenerateContentStreamEvent>(
        source,
        producer,
        stripThoughtParts,
      ),
    );
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
