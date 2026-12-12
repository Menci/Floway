import { serializeBufferedHttpResponseBody } from './http-response.ts';
import type {
  GatewayServices,
  InboundHttpResponseValue,
} from '../space.ts';
import type { HttpHeaders } from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
  sseCommentFrame,
  sseFrame,
  type HttpRequestBody,
  type ResolvedClientSettings,
  type SseWritableFrame,
  type StreamingHttpProtocol,
} from '@floway-dev/protocols/common';

const utf8Decoder = new TextDecoder();

export const COMMENT_KEEP_ALIVE: SseWritableFrame = sseCommentFrame('keepalive');

export interface EarlyStreamRoutePolicy {
  readonly protocol: StreamingHttpProtocol;
  readonly isStreamingRequest: (url: string, body: HttpRequestBody) => boolean;
  readonly keepAliveFrame: (clientSettings: ResolvedClientSettings) => SseWritableFrame;
  readonly formatBufferedErrorFrames: (
    response: InboundHttpResponseValue,
    dump: GatewayServices['dump'],
  ) => readonly SseWritableFrame[];
  readonly sseHeaders?: () => HttpHeaders;
}

export const isJsonStreamRequest = (_url: string, body: HttpRequestBody): boolean =>
  body.kind === 'json' && isJsonObject(body.value) && body.value.stream === true;

export const extractBufferedJsonOrText = (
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

export const formatOpenAIJsonDataEarlyError = (
  response: InboundHttpResponseValue,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] => {
  const { parsed, text } = extractBufferedJsonOrText(response);
  const payload = isJsonObject(parsed) && isJsonObject(parsed.error)
    ? parsed
    : { error: { message: text || `HTTP ${response.head.status}`, type: 'api_error' } };
  dump?.frame(eventFrame(payload));
  return [sseFrame(JSON.stringify(payload))];
};

export const openaiEarlyStreamPolicy = (
  protocol: StreamingHttpProtocol,
  isStreamingRequest: (url: string, body: HttpRequestBody) => boolean = isJsonStreamRequest,
): EarlyStreamRoutePolicy => ({
  protocol,
  isStreamingRequest,
  keepAliveFrame: () => COMMENT_KEEP_ALIVE,
  formatBufferedErrorFrames: formatOpenAIJsonDataEarlyError,
});
