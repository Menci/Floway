import type { GeminiGenerateContentStreamEvent } from './index.ts';
import {
  createGeminiGenerateContentCandidateCompletion,
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentTerminalEvent,
} from './to-result.ts';
import {
  decodeSseEvents,
  protocolDecodeError,
  protocolSseError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';
import { isJsonObject } from '../common/json.ts';

// `streamGenerateContent?alt=sse` writes one JSON GenerateContentResponse per
// `data:` event without a `[DONE]` sentinel. A stream can also fail with a bare
// JSON body (no `data:` field, no blank-line framing), which official clients
// treat as a protocol error and `patches/eventsource-parser@3.1.0.patch`
// forwards as a raw frame.
// https://github.com/googleapis/js-genai/blob/2cdb3b219eefced7fba83fa76474eea58d836d70/test/unit/api_client_test.ts#L136-L183
// https://github.com/googleapis/go-genai/blob/1f7179b48142fffa8bc0fa6aa1a632633688b16a/api_client_test.go#L431-L439
export const decodeGeminiGenerateContentStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
): ProtocolEventStream<GeminiGenerateContentStreamEvent, TransportError> {
  const completion = createGeminiGenerateContentCandidateCompletion();
  for await (const item of decodeSseEvents<GeminiGenerateContentStreamEvent, TransportError>(body, {
    protocol: 'Gemini generateContent',
    acceptRawFrame: true,
  })) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data: event, eventName } = item.value;
    if (isGeminiGenerateContentErrorEvent(event)) {
      yield protocolSseError('Gemini generateContent', event, eventName);
      return;
    }
    const { candidates } = event;
    if (candidates != null && (!Array.isArray(candidates) || !candidates.every(isJsonObject))) {
      yield protocolDecodeError('Expected an array of candidates in the Gemini stream event', candidates, event, eventName);
      return;
    }
    for (const [index, candidate] of (candidates ?? []).entries()) {
      const { content } = candidate;
      if (content == null) continue;
      if (!isJsonObject(content)) {
        yield protocolDecodeError(`Expected Gemini SSE candidates[${index}].content to be an object`, content, event, eventName);
        return;
      }
      const { parts } = content;
      if (parts != null && (!Array.isArray(parts) || !parts.every(isJsonObject))) {
        yield protocolDecodeError(`Expected Gemini SSE candidates[${index}].content.parts to be an array of objects`, parts, event, eventName);
        return;
      }
    }
    completion.observe(event);
    yield { ok: true, value: event };
    if (isGeminiGenerateContentTerminalEvent(event)) return;
  }
  if (!completion.isComplete()) yield protocolDecodeError(GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE);
};
