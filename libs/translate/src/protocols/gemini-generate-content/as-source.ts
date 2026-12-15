import type { SourceProtocol } from '../../composition/index.ts';
import { geminiGenerateContentErrorFromIR } from './as-source/error.ts';
import { writeGeminiGenerateContentEvents } from './as-source/events.ts';
import { readGeminiGenerateContentRequest } from './as-source/input-to.ts';
import { collectGeminiGenerateContentReplayContents, findGeminiGenerateContentSidecarOccurrences, verifyGeminiGenerateContentTurnDigest } from './as-source/round-trip.ts';
import type { TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload, GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';

export const geminiGenerateContentSourceProtocol: SourceProtocol<
  'geminiGenerateContent', GeminiGenerateContentPayload<TextValue>, GeminiGenerateContentStreamEvent
> = {
  name: 'geminiGenerateContent',
  read: readGeminiGenerateContentRequest,
  sidecarRecognition: {
    inspect: findGeminiGenerateContentSidecarOccurrences,
    verify: verifyGeminiGenerateContentTurnDigest,
    collectCandidates: collectGeminiGenerateContentReplayContents,
  },
  writeError: (error, status) => {
    const restated = geminiGenerateContentErrorFromIR(error, status);
    return { status: restated.code, body: { error: restated } };
  },
  writeEvents: (payload, records, roundTrip) => writeGeminiGenerateContentEvents(records, {
    includeThoughts: payload.generationConfig?.thinkingConfig?.includeThoughts === true,
    roundTrip,
  }),
};
