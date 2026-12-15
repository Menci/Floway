import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  createCollectStreamStage,
  protocolError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import { internalGeminiGenerateContentErrorPayload } from '../lib/errors.ts';
import { ok } from '@floway-dev/pipeline';
import { eventFrame } from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { HttpResponseHead } from '@floway-dev/upstream';

const isUnsignedPlainTextPart = (part: GeminiGenerateContentPart): boolean =>
  typeof part.text === 'string'
  && Object.keys(part).every(key => key === 'text' || (key === 'thought' && part.thought === false));

const isClosingSignedPlainTextPart = (part: GeminiGenerateContentPart): boolean =>
  typeof part.text === 'string'
  && part.text.length > 0
  && typeof part.thoughtSignature === 'string'
  && Object.keys(part).every(
    key => key === 'text' || key === 'thoughtSignature' || (key === 'thought' && part.thought === false),
  );

// `stampGeminiGenerateContentAffinityEgressStage` folds trailing signature-only
// parts onto the immediately preceding streamed text chunk (1-event window),
// and native Gemini streams likewise attach `thoughtSignature` to the closing
// text delta. Merge that closing signed chunk back into its open unsigned text
// part when materializing a single buffered `:generateContent` response so
// clients reading `parts[0].text` (e.g. Antigravity CLI's web-search reader)
// receive the complete answer in one Part.
const coalesceClosingSignedTextParts = (result: GeminiGenerateContentResult): GeminiGenerateContentResult => {
  if (result.candidates === undefined) return result;
  let changed = false;
  const candidates = result.candidates.map(candidate => {
    const parts = candidate.content?.parts;
    if (parts === undefined || parts.length < 2) return candidate;
    const merged: GeminiGenerateContentPart[] = [];
    let candidateChanged = false;
    for (const part of parts) {
      const previous = merged.at(-1);
      if (previous !== undefined && isUnsignedPlainTextPart(previous) && isClosingSignedPlainTextPart(part)) {
        merged[merged.length - 1] = {
          text: `${previous.text}${part.text}`,
          ...(previous.thought === false ? { thought: false } : {}),
          thoughtSignature: part.thoughtSignature!,
        };
        candidateChanged = true;
      } else {
        merged.push(part);
      }
    }
    if (!candidateChanged) return candidate;
    changed = true;
    return {
      ...candidate,
      content: { ...candidate.content!, parts: merged },
    };
  });
  return changed ? { ...result, candidates } : result;
};

const createGeminiGenerateContentCollector = (
  head: HttpResponseHead,
  dump: GatewayServices['dump'],
): StreamCollector<GeminiGenerateContentStreamEvent, GeminiGenerateContentResult> => {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  let errorEvent: GeminiGenerateContentErrorResponse | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorEvent !== null) return;
      if (isGeminiGenerateContentErrorEvent(event)) {
        errorEvent = event;
        return;
      }
      accumulator.accept(event);
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.status}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return protocolError(
          googleRpcHttpStatusCode(errorEvent.error.code),
          errorEvent,
          head.headers,
        );
      }
      return ok(coalesceClosingSignedTextParts(accumulator.result()));
    },
  };
};

export const collectGeminiGenerateContentStreamStage = createCollectStreamStage('geminiGenerateContent', {
  createCollector: createGeminiGenerateContentCollector,
  renderStreamError: cause => protocolError(
    502,
    internalGeminiGenerateContentErrorPayload(502, toInternalDebugError(cause)),
  ),
});
