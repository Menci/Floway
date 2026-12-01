import type {
  ProtocolError,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamResult,
  UpstreamStreamItem,
} from './upstream.ts';
import { getHeader } from '@floway-dev/http';
import type { HttpResponseFact, HttpStreamError, HttpTransportResult } from '@floway-dev/http';
import type { HostScope, ManagedStream, ProducerScope, Result } from '@floway-dev/pipeline';
import {
  decodeAnthropicMessagesCountTokensResult,
  decodeAnthropicMessagesStream,
} from '@floway-dev/protocols/anthropic-messages';
import {
  isEventStreamMediaType,
  isJsonObject,
  parseJSONWithRawNumbers,
} from '@floway-dev/protocols/common';
import type {
  JsonObject,
  ProtocolByteStream,
  ProtocolEventStream,
  ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  decodeGeminiGenerateContentCountTokensResult,
  decodeGeminiGenerateContentStream,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  decodeOpenAIAudioTranscriptionsResult,
  decodeOpenAIAudioTranscriptionsStream,
} from '@floway-dev/protocols/openai-audio';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import {
  decodeOpenAICompletionsResult,
  decodeOpenAICompletionsStream,
} from '@floway-dev/protocols/openai-completions';
import { decodeOpenAIImagesStream } from '@floway-dev/protocols/openai-images';
import {
  decodeOpenAIResponsesCompactionResult,
  decodeOpenAIResponsesStream,
} from '@floway-dev/protocols/openai-responses';

export const DEFAULT_MAX_UPSTREAM_BODY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_UPSTREAM_ERROR_BODY_BYTES = 1024 * 1024;

const NON_SSE_SNIPPET_MAX_BYTES = 4096;
const NON_SSE_SNIPPET_MAX_CHARS = 1024;

const textDecoder = new TextDecoder();

export type UpstreamBodyReadError =
  | { readonly kind: 'transport'; readonly error: HttpStreamError }
  | { readonly kind: 'too-large'; readonly maxBytes: number };

export type UpstreamStreamDecoder<Item> = (
  body: ProtocolByteStream<HttpStreamError>,
) => ProtocolEventStream<Item, HttpStreamError>;

export type UpstreamScalarDecoder<Value> = (
  bytes: Uint8Array,
  response: HttpResponseFact<null>,
) => Result<Value, string>;

export type ParseResponseConfig<Op extends UpstreamOperation> =
  | {
    readonly decodeStream: UpstreamStreamDecoder<UpstreamStreamItem<Op>>;
    readonly decodeScalar?: UpstreamScalarDecoder<UpstreamResult<Op>>;
    readonly maxBodyBytes?: number;
    readonly maxErrorBytes?: number;
  }
  | {
    readonly decodeStream?: never;
    readonly decodeScalar: UpstreamScalarDecoder<UpstreamResult<Op>>;
    readonly maxBodyBytes?: number;
    readonly maxErrorBytes?: number;
  };

export interface ParsedUpstreamError {
  readonly http: HttpResponseFact<null>;
  readonly error: ProtocolError;
}

export interface ParsedUpstreamResponse<Op extends UpstreamOperation> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
}

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
};

export const stripHttpResponseBody = (response: HttpResponseFact): HttpResponseFact<null> => ({
  status: response.status,
  headers: response.headers,
  body: null,
  startedAt: response.startedAt,
});

export const transportFailureError = (error: HttpStreamError): ProtocolError => ({
  body: error.message,
  source: 'upstream',
  status: 502,
});

export const readUpstreamBody = async (
  body: ManagedStream<Uint8Array, HttpStreamError> | null,
  scope: Pick<HostScope, 'read'>,
  maxBytes: number = DEFAULT_MAX_UPSTREAM_BODY_BYTES,
): Promise<Result<Uint8Array, UpstreamBodyReadError>> => {
  if (body === null) return { ok: true, value: new Uint8Array(0) };

  const cursor = scope.read(body);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceeded = false;

  try {
    for await (const frame of cursor) {
      if (!frame.ok) {
        return { ok: false, error: { kind: 'transport', error: frame.error } };
      }
      totalBytes += frame.value.byteLength;
      if (totalBytes > maxBytes) {
        exceeded = true;
        break;
      }
      if (frame.value.byteLength > 0) {
        chunks.push(frame.value);
      }
    }
  } finally {
    if (exceeded) {
      cursor.discard();
    }
  }

  if (exceeded) {
    return { ok: false, error: { kind: 'too-large', maxBytes } };
  }

  return { ok: true, value: concatChunks(chunks, totalBytes) };
};

const formatSnippet = (chunks: readonly Uint8Array[], totalBytes: number, truncatedByBytes: boolean): string => {
  const text = textDecoder.decode(concatChunks(chunks, totalBytes));
  if (text.length === 0) return '<empty>';
  if (text.length > NON_SSE_SNIPPET_MAX_CHARS) {
    return `${text.slice(0, NON_SSE_SNIPPET_MAX_CHARS)}...[truncated]`;
  }
  return truncatedByBytes ? `${text}...[truncated]` : text;
};

const readBodySnippet = async (
  body: ManagedStream<Uint8Array, HttpStreamError> | null,
  scope: Pick<HostScope, 'read'>,
  maxBytes: number = NON_SSE_SNIPPET_MAX_BYTES,
): Promise<string> => {
  if (body === null) return '<empty>';

  const cursor = scope.read(body);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  let stoppedEarly = false;

  try {
    for await (const frame of cursor) {
      if (!frame.ok) {
        return totalBytes === 0 ? '<unreadable>' : formatSnippet(chunks, totalBytes, true);
      }
      if (frame.value.byteLength === 0) continue;
      const remaining = maxBytes - totalBytes;
      if (frame.value.byteLength >= remaining) {
        if (remaining > 0) {
          chunks.push(frame.value.byteLength === remaining ? frame.value : frame.value.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        stoppedEarly = true;
        break;
      }
      chunks.push(frame.value);
      totalBytes += frame.value.byteLength;
    }
  } finally {
    if (stoppedEarly) {
      cursor.discard();
    }
  }

  if (totalBytes === 0) return '<empty>';
  return formatSnippet(chunks, totalBytes, truncated);
};

export const parseUpstreamErrorResponse = async (
  response: HttpResponseFact<ManagedStream<Uint8Array, HttpStreamError> | null>,
  scope: Pick<HostScope, 'read'>,
  maxBytes: number = DEFAULT_MAX_UPSTREAM_ERROR_BODY_BYTES,
): Promise<ParsedUpstreamError> => {
  const http = stripHttpResponseBody(response);
  const read = await readUpstreamBody(response.body, scope, maxBytes);
  if (!read.ok) {
    const body = read.error.kind === 'transport'
      ? read.error.error.message
      : `Upstream error response body exceeded ${read.error.maxBytes} bytes`;
    return {
      http,
      error: {
        body,
        source: 'upstream',
        status: response.status,
        headers: response.headers,
      },
    };
  }

  const text = textDecoder.decode(read.value);
  let body: JsonObject | string = text;
  if (text.length > 0) {
    try {
      const parsed = parseJSONWithRawNumbers(text);
      if (isJsonObject(parsed)) {
        body = parsed;
      }
    } catch {
      // Non-JSON upstream error bodies travel as raw text for protocol envelope synthesis.
    }
  }

  return {
    http,
    error: {
      body,
      source: 'upstream',
      status: response.status,
      headers: response.headers,
    },
  };
};

const wrapDecodedStream = <Item>(
  body: ManagedStream<Uint8Array, HttpStreamError>,
  decode: UpstreamStreamDecoder<Item>,
  scope: Pick<ProducerScope<object>, 'wrapStream'>,
): ManagedStream<Item, ProtocolStreamError<HttpStreamError>> =>
  scope.wrapStream<Uint8Array, HttpStreamError, Item, ProtocolStreamError<HttpStreamError>>(
    body,
    async function* (inner, producer) {
      const cursor = producer.read(inner);
      try {
        for await (const item of decode(cursor)) {
          yield item;
          if (!item.ok) return;
        }
      } finally {
        cursor.discard();
      }
    },
  );

export const parseStreamResponse = async <Op extends UpstreamOperation>(
  httpResult: HttpTransportResult,
  decode: UpstreamStreamDecoder<UpstreamStreamItem<Op>>,
  scope: Pick<ProducerScope<object>, 'read' | 'wrapStream'>,
  options?: { readonly maxErrorBytes?: number },
): Promise<ParsedUpstreamResponse<Op>> => {
  if (!httpResult.ok) {
    return {
      http: null,
      outcome: { kind: 'error', error: transportFailureError(httpResult.error) },
    };
  }

  const response = httpResult.value;
  if (response.status < 200 || response.status >= 300) {
    const parsed = await parseUpstreamErrorResponse(response, scope, options?.maxErrorBytes);
    return {
      http: parsed.http,
      outcome: { kind: 'error', error: parsed.error },
    };
  }

  const contentType = getHeader(response.headers, 'content-type') ?? '';
  if (!isEventStreamMediaType(contentType)) {
    const snippet = await readBodySnippet(response.body, scope);
    return {
      http: stripHttpResponseBody(response),
      outcome: {
        kind: 'error',
        error: {
          body: `Upstream returned ${response.status} with content-type "${contentType || 'unknown'}" but stream is required (expected text/event-stream). Body: ${snippet}`,
          source: 'upstream',
          status: 502,
        },
      },
    };
  }

  if (response.body === null) {
    return {
      http: stripHttpResponseBody(response),
      outcome: {
        kind: 'error',
        error: {
          body: 'Upstream returned a streaming response with no body.',
          source: 'upstream',
          status: 502,
        },
      },
    };
  }

  return {
    http: stripHttpResponseBody(response),
    outcome: { kind: 'stream', stream: wrapDecodedStream(response.body, decode, scope) },
  };
};

export const parseResponse = async <Op extends UpstreamOperation>(
  httpResult: HttpTransportResult,
  scope: Pick<ProducerScope<object>, 'read' | 'wrapStream'>,
  config: ParseResponseConfig<Op>,
): Promise<ParsedUpstreamResponse<Op>> => {
  if (config.decodeStream !== undefined && config.decodeScalar === undefined) {
    return await parseStreamResponse<Op>(
      httpResult,
      config.decodeStream,
      scope,
      config.maxErrorBytes === undefined ? undefined : { maxErrorBytes: config.maxErrorBytes },
    );
  }

  if (!httpResult.ok) {
    return {
      http: null,
      outcome: { kind: 'error', error: transportFailureError(httpResult.error) },
    };
  }

  const response = httpResult.value;
  if (response.status < 200 || response.status >= 300) {
    const parsed = await parseUpstreamErrorResponse(response, scope, config.maxErrorBytes);
    return {
      http: parsed.http,
      outcome: { kind: 'error', error: parsed.error },
    };
  }

  const contentType = getHeader(response.headers, 'content-type') ?? '';
  if (config.decodeStream !== undefined && isEventStreamMediaType(contentType)) {
    if (response.body === null) {
      return {
        http: stripHttpResponseBody(response),
        outcome: {
          kind: 'error',
          error: {
            body: 'Upstream returned a streaming response with no body.',
            source: 'upstream',
            status: 502,
          },
        },
      };
    }
    return {
      http: stripHttpResponseBody(response),
      outcome: { kind: 'stream', stream: wrapDecodedStream(response.body, config.decodeStream, scope) },
    };
  }

  const http = stripHttpResponseBody(response);
  const read = await readUpstreamBody(response.body, scope, config.maxBodyBytes);
  if (!read.ok) {
    const body = read.error.kind === 'transport'
      ? read.error.error.message
      : `Upstream response body exceeded ${read.error.maxBytes} bytes`;
    return {
      http,
      outcome: {
        kind: 'error',
        error: {
          body,
          source: 'upstream',
          status: 502,
        },
      },
    };
  }

  const decoded = config.decodeScalar!(read.value, http);
  if (!decoded.ok) {
    return {
      http,
      outcome: {
        kind: 'error',
        error: {
          body: decoded.error,
          source: 'upstream',
          status: 502,
        },
      },
    };
  }

  return {
    http,
    outcome: { kind: 'result', value: decoded.value },
  };
};

const formatErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const decodeJsonBody = <Value>(
  label: string,
  validate: (parsed: unknown) => Result<Value, unknown>,
): UpstreamScalarDecoder<Value> => bytes => {
  const text = textDecoder.decode(bytes);
  let parsed: unknown;
  try {
    parsed = parseJSONWithRawNumbers(text);
  } catch (error) {
    return { ok: false, error: `Invalid ${label} JSON response: ${formatErrorMessage(error)}` };
  }
  const validated = validate(parsed);
  if (!validated.ok) {
    return { ok: false, error: formatErrorMessage(validated.error) };
  }
  return validated;
};

export const decodeJsonObjectBody = (label: string): UpstreamScalarDecoder<JsonObject> =>
  decodeJsonBody(label, parsed => (
    isJsonObject(parsed)
      ? { ok: true, value: parsed }
      : { ok: false, error: `${label} response body must be a JSON object` }
  ));

export const decodeRawBytesBody: UpstreamScalarDecoder<Uint8Array> = bytes => ({ ok: true, value: bytes });

const decodeAudioTranscriptionsBody: UpstreamScalarDecoder<Uint8Array> = (bytes, response) => {
  const result = decodeOpenAIAudioTranscriptionsResult(bytes, getHeader(response.headers, 'content-type'));
  if (!result.ok) {
    return { ok: false, error: `Invalid OpenAI Audio Transcriptions JSON response: ${formatErrorMessage(result.error)}` };
  }
  return result;
};

const DEFAULT_PARSE_RESPONSE_CONFIGS: { readonly [Op in UpstreamOperation]: ParseResponseConfig<Op> } = {
  openaiChatCompletions: { decodeStream: decodeOpenAIChatCompletionsStream },
  openaiResponses: { decodeStream: decodeOpenAIResponsesStream },
  openaiResponsesCompact: {
    decodeScalar: decodeJsonBody('OpenAI Responses compaction', decodeOpenAIResponsesCompactionResult),
  },
  anthropicMessages: { decodeStream: decodeAnthropicMessagesStream },
  anthropicMessagesCountTokens: {
    decodeScalar: decodeJsonBody('Anthropic Messages count_tokens', decodeAnthropicMessagesCountTokensResult),
  },
  geminiGenerateContent: { decodeStream: decodeGeminiGenerateContentStream },
  geminiGenerateContentCountTokens: {
    decodeScalar: decodeJsonBody('Gemini countTokens', decodeGeminiGenerateContentCountTokensResult),
  },
  openaiCompletions: {
    decodeStream: decodeOpenAICompletionsStream,
    decodeScalar: decodeJsonBody('OpenAI Completions', decodeOpenAICompletionsResult),
  },
  openaiEmbeddings: { decodeScalar: decodeJsonObjectBody('OpenAI Embeddings') },
  openaiImagesGenerations: {
    decodeStream: decodeOpenAIImagesStream,
    decodeScalar: decodeJsonObjectBody('OpenAI Images Generations'),
  },
  openaiImagesEdits: {
    decodeStream: decodeOpenAIImagesStream,
    decodeScalar: decodeJsonObjectBody('OpenAI Images Edits'),
  },
  openaiAudioTranscriptions: {
    decodeStream: decodeOpenAIAudioTranscriptionsStream,
    decodeScalar: decodeAudioTranscriptionsBody,
  },
  rerank: { decodeScalar: decodeRawBytesBody },
  decision: { decodeScalar: decodeRawBytesBody },
  alphaSearch: { decodeScalar: decodeJsonObjectBody('Alpha Search') },
};

export const defaultParseResponseConfig = <Op extends UpstreamOperation>(
  op: Op,
): ParseResponseConfig<Op> => DEFAULT_PARSE_RESPONSE_CONFIGS[op];
