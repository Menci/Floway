import type { ProtocolFrame } from '../common/index.ts';
import { isGeminiGenerateContentErrorEvent } from './error.ts';
import type { GeminiGenerateContentStreamEvent } from './index.ts';
import { isGeminiGenerateContentTerminalFinishReason, reassembleGeminiGenerateContentEvents } from './reassemble.ts';
import { readSafeJsonInteger } from '@floway-dev/json-shared';

export const GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE = 'Gemini generateContent stream ended without a terminal event.';

// Protobuf default enum zero values (`BLOCK_REASON_UNSPECIFIED` in REST proto,
// `BLOCKED_REASON_UNSPECIFIED` in `@google/genai`) and empty strings are non-blocking.
// https://github.com/googleapis/googleapis/blob/e7513c828b8db536fa12fc5493d541f323aedf90/google/ai/generativelanguage/v1beta/generative_service.proto#L596-L618
// https://ai.google.dev/api/generate-content#BlockReason
export const isGeminiGenerateContentPromptBlockReason = (
  reason: string | null | undefined,
): reason is string =>
  typeof reason === 'string' && reason !== '' && reason !== 'BLOCK_REASON_UNSPECIFIED' && reason !== 'BLOCKED_REASON_UNSPECIFIED';

export const isGeminiGenerateContentTerminalEvent = (event: GeminiGenerateContentStreamEvent): boolean =>
  isGeminiGenerateContentErrorEvent(event) || ('promptFeedback' in event && isGeminiGenerateContentPromptBlockReason(event.promptFeedback?.blockReason));

export const createGeminiGenerateContentCandidateCompletion = () => {
  const observed = new Set<number>();
  const finished = new Set<number>();
  return {
    observe: (event: GeminiGenerateContentStreamEvent): void => {
      if (!('candidates' in event)) return;
      for (const candidate of event.candidates ?? []) {
        // Candidate indexes are independent, and an absent finish_reason means that
        // candidate has not stopped. A later index may appear before an earlier one finishes.
        // https://github.com/googleapis/googleapis/blob/e7513c828b8db536fa12fc5493d541f323aedf90/google/ai/generativelanguage/v1beta/generative_service.proto#L686-L762
        const index = candidate.index === undefined ? 0 : readSafeJsonInteger(candidate.index);
        if (index === undefined || index < 0) throw new RangeError(`Invalid Gemini candidate index: ${String(candidate.index)}`);
        observed.add(index);
        if (isGeminiGenerateContentTerminalFinishReason(candidate.finishReason)) finished.add(index);
      }
    },
    isComplete: (): boolean => observed.size > 0 && [...observed].every(index => finished.has(index)),
  };
};

const geminiGenerateContentEventsUntilTerminal = async function* (frames: AsyncIterable<ProtocolFrame<GeminiGenerateContentStreamEvent>>): AsyncGenerator<GeminiGenerateContentStreamEvent> {
  const completion = createGeminiGenerateContentCandidateCompletion();
  for await (const frame of frames) {
    if (frame.type === 'done') break;

    yield frame.event;
    if (isGeminiGenerateContentTerminalEvent(frame.event)) return;
    completion.observe(frame.event);
  }

  if (!completion.isComplete()) throw new Error(GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE);
};

export const collectGeminiGenerateContentProtocolEventsToResult = async (frames: AsyncIterable<ProtocolFrame<GeminiGenerateContentStreamEvent>>) =>
  await reassembleGeminiGenerateContentEvents(geminiGenerateContentEventsUntilTerminal(frames));
