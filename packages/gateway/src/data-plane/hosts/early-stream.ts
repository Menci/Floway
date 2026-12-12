import type { DumpAccumulator } from '../../dump/accumulator.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../pipelines/chat/openai-responses/lib/items.ts';
import { serializeBufferedHttpResponseBody, type InboundHttpResponseValue } from '../pipelines/common/index.ts';
import {
  eventFrame,
  sseCommentFrame,
  sseFrame,
  sseRawFrame,
  type HttpRequestBody,
  type ResolvedClientSettings,
  type SseWritableFrame,
  type StreamingHttpProtocol,
} from '@floway-dev/protocols/common';

// Grace period before committing an early HTTP 200 SSE response. Fast local
// validation failures and fast upstream responses (including 4xx/5xx with
// headers like Retry-After) settle inside this window and preserve verbatim
// HTTP status and headers; only slow upstream TTFB crosses into early SSE.
export const EARLY_STREAM_GRACE_PERIOD_MS = 5_000;

const COMMENT_KEEP_ALIVE: SseWritableFrame = sseCommentFrame('keepalive');
const PING_KEEP_ALIVE: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');
// GenerateContent defines no keep-alive event and Google's Go SDK rejects SSE comments.
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
const GEMINI_KEEP_ALIVE: SseWritableFrame = sseRawFrame('\n\n');
const DONE_FRAME: SseWritableFrame = sseFrame('[DONE]');

const utf8Decoder = new TextDecoder();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isJsonStreamRequest = (_url: string, body: HttpRequestBody): boolean =>
  body.kind === 'json' && isRecord(body.value) && body.value.stream === true;

const isGeminiSseRequest = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return parsed.pathname.endsWith(':streamGenerateContent')
      && parsed.searchParams.get('alt') === 'sse';
  } catch {
    return false;
  }
};

const isAudioStreamRequest = (_url: string, body: HttpRequestBody): boolean => {
  if (body.kind === 'json') return isRecord(body.value) && body.value.stream === true;
  if (body.kind === 'multipart') {
    return body.parts.some(part => part.name === 'stream' && part.value === 'true');
  }
  return false;
};

// Rust `eventsource-stream` discards SSE comments without yielding, so clients
// such as OpenAI Codex never reset their stream idle timer on `: keepalive`,
// whereas `event: ping` + `{"type":"ping"}` resets the timer and hits their
// wildcard branch. Official Node/Python SDK stream helpers reject unknown event
// types, so this remains opt-in via client settings.
// https://github.com/jpopesculian/eventsource-stream/blob/3d46f1c758f9ee4681e9da0427556d24c53f9c01/src/event_stream.rs#L70
// https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/codex-api/src/sse/responses.rs#L622-L720
export const openaiResponsesKeepAliveFrame = (clientSettings: ResolvedClientSettings): SseWritableFrame =>
  clientSettings.openaiResponsesPingKeepAlive.value ? PING_KEEP_ALIVE : COMMENT_KEEP_ALIVE;

const extractBufferedJsonOrText = (
  response: InboundHttpResponseValue,
): { readonly parsed: unknown; readonly text: string } => {
  if (response.body.kind === 'sse') {
    return { parsed: null, text: `HTTP ${response.head.status}` };
  }
  const bytes = serializeBufferedHttpResponseBody(response.body);
  const text = bytes !== null && bytes.byteLength > 0 ? utf8Decoder.decode(bytes) : `HTTP ${response.head.status}`;
  if (response.body.kind === 'json') {
    return { parsed: response.body.value, text };
  }
  try {
    return { parsed: JSON.parse(text), text };
  } catch {
    return { parsed: null, text };
  }
};

const formatOpenAIResponsesEarlyError = (
  response: InboundHttpResponseValue,
  dump: DumpAccumulator | null,
): readonly SseWritableFrame[] => {
  const { parsed, text } = extractBufferedJsonOrText(response);
  let code = `http_${response.head.status}`;
  let message = text || `HTTP ${response.head.status}`;
  let nestedError: Record<string, unknown> = { code, message };

  if (isRecord(parsed)) {
    if (isRecord(parsed.error)) {
      const errObj = parsed.error;
      if (typeof errObj.code === 'string') code = errObj.code;
      else if (typeof errObj.type === 'string') code = errObj.type;
      if (typeof errObj.message === 'string') message = errObj.message;
      nestedError = { ...errObj, code, message };
    } else if (typeof parsed.message === 'string') {
      if (typeof parsed.code === 'string') code = parsed.code;
      message = parsed.message;
      nestedError = { code, message };
    }
  }

  const event = {
    type: 'error',
    sequence_number: 0,
    code,
    message,
    param: null,
    error: nestedError,
  };
  dump?.frame(eventFrame(event));
  return [sseFrame(JSON.stringify(event), 'error'), DONE_FRAME];
};

const formatAnthropicEarlyError = (
  response: InboundHttpResponseValue,
  dump: DumpAccumulator | null,
): readonly SseWritableFrame[] => {
  const { parsed, text } = extractBufferedJsonOrText(response);
  const event = isRecord(parsed) && parsed.type === 'error' && isRecord(parsed.error)
    ? parsed
    : {
        type: 'error',
        error: {
          type: 'api_error',
          message: isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string'
            ? parsed.error.message
            : text || `HTTP ${response.head.status}`,
        },
      };
  dump?.frame(eventFrame(event));
  return [sseFrame(JSON.stringify(event), 'error')];
};

const formatOpenAIJsonDataEarlyError = (
  response: InboundHttpResponseValue,
  dump: DumpAccumulator | null,
): readonly SseWritableFrame[] => {
  const { parsed, text } = extractBufferedJsonOrText(response);
  const payload = isRecord(parsed) && isRecord(parsed.error)
    ? parsed
    : { error: { message: text || `HTTP ${response.head.status}`, type: 'api_error' } };
  dump?.frame(eventFrame(payload));
  return [sseFrame(JSON.stringify(payload))];
};

const formatGeminiEarlyError = (
  response: InboundHttpResponseValue,
  dump: DumpAccumulator | null,
): readonly SseWritableFrame[] => {
  const { parsed, text } = extractBufferedJsonOrText(response);
  const payload = isRecord(parsed) && isRecord(parsed.error)
    ? parsed
    : { error: { code: response.head.status, message: text || `HTTP ${response.head.status}`, status: 'UNKNOWN' } };
  dump?.frame(eventFrame(payload));
  return [sseFrame(JSON.stringify(payload))];
};

export interface EarlyStreamRoutePolicy {
  readonly protocol: StreamingHttpProtocol;
  readonly isStreamingRequest: (url: string, body: HttpRequestBody) => boolean;
  readonly keepAliveFrame: (clientSettings: ResolvedClientSettings) => SseWritableFrame;
  readonly formatBufferedErrorFrames: (
    response: InboundHttpResponseValue,
    dump: DumpAccumulator | null,
  ) => readonly SseWritableFrame[];
  readonly extraSseHeaders?: ReadonlyArray<readonly [string, string]>;
}

export const EARLY_STREAM_POLICIES: Readonly<Record<StreamingHttpProtocol, EarlyStreamRoutePolicy>> = {
  openaiResponses: {
    protocol: 'openaiResponses',
    isStreamingRequest: isJsonStreamRequest,
    keepAliveFrame: openaiResponsesKeepAliveFrame,
    formatBufferedErrorFrames: formatOpenAIResponsesEarlyError,
    extraSseHeaders: [[OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE]],
  },
  openaiChatCompletions: {
    protocol: 'openaiChatCompletions',
    isStreamingRequest: isJsonStreamRequest,
    keepAliveFrame: () => COMMENT_KEEP_ALIVE,
    formatBufferedErrorFrames: formatOpenAIJsonDataEarlyError,
  },
  anthropicMessages: {
    protocol: 'anthropicMessages',
    isStreamingRequest: isJsonStreamRequest,
    keepAliveFrame: () => PING_KEEP_ALIVE,
    formatBufferedErrorFrames: formatAnthropicEarlyError,
  },
  geminiGenerateContent: {
    protocol: 'geminiGenerateContent',
    isStreamingRequest: url => isGeminiSseRequest(url),
    keepAliveFrame: () => GEMINI_KEEP_ALIVE,
    formatBufferedErrorFrames: formatGeminiEarlyError,
  },
  openaiCompletions: {
    protocol: 'openaiCompletions',
    isStreamingRequest: isJsonStreamRequest,
    keepAliveFrame: () => COMMENT_KEEP_ALIVE,
    formatBufferedErrorFrames: formatOpenAIJsonDataEarlyError,
  },
  openaiAudioTranscriptions: {
    protocol: 'openaiAudioTranscriptions',
    isStreamingRequest: isAudioStreamRequest,
    keepAliveFrame: () => COMMENT_KEEP_ALIVE,
    formatBufferedErrorFrames: formatOpenAIJsonDataEarlyError,
  },
};
