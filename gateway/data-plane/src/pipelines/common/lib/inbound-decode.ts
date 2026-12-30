import type { GatewayAuth } from '../services.ts';
import type { InboundHttpBodyReadError, InboundHttpRequestBody } from '../space.ts';
import {
  createInboundJsonSpillParser,
  createInboundMultipartStreamParser,
  INBOUND_OFFLOAD_BODY_THRESHOLD_BYTES,
  InboundOffloadSession,
  isInboundOffloadEnabled,
  WEBSOCKET_INBOUND_PACK_STAGE_GRACE_MS,
} from './inbound-offload.ts';
import {
  createMultipartStreamParser,
  extractMultipartBoundary,
  MultipartParseError,
  parseMultipartBytes,
} from './multipart.ts';
import type { DumpAccumulator } from '@floway-dev/gateway-dump';
import type { Repo } from '@floway-dev/gateway-repo';
import type { WebSocketMessage } from '@floway-dev/http';
import { JsonStreamParseError } from '@floway-dev/json';
import { parseJSONWithRawNumbers, type JsonSpillSchema } from '@floway-dev/json-shared';
import { getHeader, type HttpHeaders, type StreamReader } from '@floway-dev/pipeline';
import type { FileStore } from '@floway-dev/platform';
import { isMultipartFormDataMediaType } from '@floway-dev/protocols/common';

const MESSAGE_UTF8_CHUNK_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const formatInboundStreamError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

export const concatByteChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export const webSocketMessageText = (message: WebSocketMessage): string =>
  message.kind === 'text' ? message.text : utf8Decoder.decode(message.bytes);

const webSocketMessageUtf8ReachesThreshold = (
  message: WebSocketMessage,
  thresholdBytes: number,
): boolean => {
  if (message.kind === 'binary') return message.bytes.byteLength >= thresholdBytes;
  const text = message.text;
  if (text.length >= thresholdBytes) return true;
  if (text.length * 3 < thresholdBytes) return false;

  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes >= thresholdBytes) return true;
  }
  return false;
};

// Yields UTF-8 chunks of a WebSocket message without allocating a full-message
// `Uint8Array`. Text encoding copies each chunk out of its reused scratch buffer
// so consumers that retain chunks (such as inline dump buffers) never observe
// aliasing; binary messages yield zero-copy `subarray` views of `message.bytes`.
function* webSocketMessageUtf8Chunks(
  message: WebSocketMessage,
  chunkBytes: number = MESSAGE_UTF8_CHUNK_BYTES,
): Generator<Uint8Array, void, void> {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 4) {
    throw new RangeError(`chunkBytes must be a safe integer >= 4 (got ${chunkBytes})`);
  }
  if (message.kind === 'binary') {
    const bytes = message.bytes;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkBytes));
    }
    return;
  }

  const text = message.text;
  if (text.length === 0) return;

  const scratch = new Uint8Array(Math.min(chunkBytes, text.length * 3));
  let offset = 0;
  while (offset < text.length) {
    let sliceEnd = Math.min(text.length, offset + scratch.byteLength);
    if (sliceEnd < text.length) {
      const lastUnit = text.charCodeAt(sliceEnd - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) sliceEnd -= 1;
    }
    const slice = offset === 0 && sliceEnd === text.length ? text : text.slice(offset, sliceEnd);
    const { read, written } = textEncoder.encodeInto(slice, scratch);
    offset += read;
    yield scratch.slice(0, written);
  }
}

const createTextBodyDecoder = () => {
  const parts: string[] = [];
  const fatal = new TextDecoder('utf-8', { fatal: true });
  return {
    push(chunk: Uint8Array): boolean {
      if (chunk.byteLength === 0) return true;
      try {
        const decoded = fatal.decode(chunk, { stream: true });
        if (decoded.length > 0) parts.push(decoded);
        return true;
      } catch {
        parts.length = 0;
        return false;
      }
    },
    finish(): string | null {
      try {
        const tail = fatal.decode();
        if (tail.length > 0) parts.push(tail);
      } catch {
        parts.length = 0;
        return null;
      }
      const text = parts.join('');
      parts.length = 0;
      return text;
    },
  };
};

type TextBodyDecoder = ReturnType<typeof createTextBodyDecoder>;

const parseDecodedTextBody = (text: string | null): InboundHttpRequestBody => {
  if (text === null) return { kind: 'invalid-json' };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { kind: 'invalid-json' };
  try {
    return { kind: 'json', value: parseJSONWithRawNumbers(trimmed) };
  } catch {
    return { kind: 'invalid-json' };
  }
};

export const parseDeclaredContentLength = (header: string | undefined): number | null => {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
};

interface InboundHttpBodyDecodedValue {
  readonly body: InboundHttpRequestBody;
  readonly offload: InboundOffloadSession | null;
}

export type InboundHttpBodyDecodeResult =
  | ({ readonly ok: true } & InboundHttpBodyDecodedValue)
  | {
    readonly ok: false;
    readonly maxBodyBytes: number;
  };

type StreamedBodyConsumer = {
  readonly session: InboundOffloadSession | null;
  feed(chunk: Uint8Array): Promise<boolean>;
  finish(): Promise<InboundHttpBodyDecodedValue>;
  abort(reason?: unknown): Promise<void>;
};

type StreamedBodyReadState =
  | { readonly kind: 'pending'; chunks: Uint8Array[] }
  | { readonly kind: 'active'; readonly consumer: StreamedBodyConsumer }
  | { readonly kind: 'invalid' };

interface StreamedBodyFormat {
  readonly initialMode: 'pending' | 'inline' | 'invalid';
  readonly invalidBody: InboundHttpRequestBody;
  createInline(): StreamedBodyConsumer;
  createOffload(): StreamedBodyConsumer;
  finishPending(chunks: Uint8Array[], totalBytes: number): Promise<InboundHttpRequestBody>;
}

const cleanupStreamedConsumer = async (
  consumer: StreamedBodyConsumer,
  reason?: unknown,
): Promise<void> => {
  if (consumer.session === null) return;
  await consumer.abort(reason);
  await consumer.session.discard(reason);
};

const drainChunksIntoTextDecoder = (chunks: Uint8Array[]): TextBodyDecoder | null => {
  const decoder = createTextBodyDecoder();
  chunks.reverse();
  while (chunks.length > 0) {
    if (!decoder.push(chunks.pop()!)) {
      chunks.length = 0;
      return null;
    }
  }
  return decoder;
};

const createOffloadParserConsumer = <TResult>(options: {
  readonly session: InboundOffloadSession;
  readonly parser: {
    feed(chunk: Uint8Array): Promise<void>;
    finish(): Promise<TResult>;
    abort(reason?: unknown): Promise<void>;
  };
  readonly isParseError: (err: unknown) => boolean;
  readonly wrapResult: (result: TResult) => InboundHttpRequestBody;
  readonly invalidBody: InboundHttpRequestBody;
}): StreamedBodyConsumer => {
  const { session, parser, isParseError, wrapResult, invalidBody } = options;
  const cleanup = async (reason?: unknown): Promise<void> => {
    await parser.abort(reason);
    await session.discard(reason);
  };
  return {
    session,
    async feed(chunk: Uint8Array): Promise<boolean> {
      try {
        await parser.feed(chunk);
        return true;
      } catch (err) {
        if (isParseError(err)) {
          await cleanup(err);
          return false;
        }
        throw err;
      }
    },
    async finish(): Promise<InboundHttpBodyDecodedValue> {
      try {
        const result = await parser.finish();
        const hasPack = await session.commit();
        return { body: wrapResult(result), offload: hasPack ? session : null };
      } catch (err) {
        await cleanup(err);
        if (isParseError(err)) return { body: invalidBody, offload: null };
        throw err;
      }
    },
    abort: reason => parser.abort(reason),
  };
};

// Reads an inbound HTTP body stream in one pass alongside streaming dump
// capture. Formats starting in `pending` buffer raw chunks until
// `INBOUND_OFFLOAD_BODY_THRESHOLD_BYTES` is declared or received, so smaller
// bodies skip the `site_settings` lookup while larger bodies stream through an
// inline or offloaded parser.
const readAndParseStreamedHttpBody = async (
  reader: StreamReader<Uint8Array, InboundHttpBodyReadError>,
  declaredLength: number | null,
  contentType: string,
  dump: DumpAccumulator | null,
  repo: Repo,
  signal: AbortSignal,
  format: StreamedBodyFormat,
  maxBodyBytes: number | undefined,
): Promise<InboundHttpBodyDecodeResult> => {
  let state: StreamedBodyReadState;
  if (format.initialMode === 'invalid') {
    state = { kind: 'invalid' };
  } else if (format.initialMode === 'inline') {
    state = { kind: 'active', consumer: format.createInline() };
  } else if (declaredLength !== null && declaredLength >= INBOUND_OFFLOAD_BODY_THRESHOLD_BYTES) {
    state = {
      kind: 'active',
      consumer: (await isInboundOffloadEnabled(repo))
        ? format.createOffload()
        : format.createInline(),
    };
  } else {
    state = { kind: 'pending', chunks: [] };
  }
  let bodyByteLength = 0;

  const requestDump = dump?.beginRequestBody(contentType) ?? null;
  try {
    for await (const item of reader) {
      if (!item.ok) {
        if (state.kind === 'active') await cleanupStreamedConsumer(state.consumer, item.error.error);
        await requestDump?.fail(item.error.error, formatInboundStreamError(item.error.error));
        return { ok: true, body: { kind: 'none' }, offload: null };
      }
      const value = item.value;
      if (value.byteLength === 0) continue;

      if (maxBodyBytes !== undefined && bodyByteLength + value.byteLength > maxBodyBytes) {
        const limitError = new Error(`Request body exceeded maximum allowed size of ${maxBodyBytes} bytes.`);
        if (state.kind === 'active') await cleanupStreamedConsumer(state.consumer, limitError);
        else if (state.kind === 'pending') state.chunks = [];
        await requestDump?.fail(limitError, limitError.message);
        return { ok: false, maxBodyBytes };
      }

      bodyByteLength += value.byteLength;
      await requestDump?.write(value);

      if (state.kind === 'pending') {
        state.chunks.push(value);
        if (bodyByteLength >= INBOUND_OFFLOAD_BODY_THRESHOLD_BYTES) {
          const chunks = state.chunks;
          state.chunks = [];
          const consumer = (await isInboundOffloadEnabled(repo))
            ? format.createOffload()
            : format.createInline();
          state = { kind: 'active', consumer };
          chunks.reverse();
          while (chunks.length > 0) {
            if (!(await consumer.feed(chunks.pop()!))) {
              chunks.length = 0;
              state = { kind: 'invalid' };
              break;
            }
          }
        }
      } else if (state.kind === 'active') {
        if (!(await state.consumer.feed(value))) {
          state = { kind: 'invalid' };
        }
      }
    }
  } catch (err) {
    if (state.kind === 'active') await cleanupStreamedConsumer(state.consumer, err);
    await requestDump?.fail(err, formatInboundStreamError(err));
    throw err;
  }

  if (signal.aborted) {
    if (state.kind === 'active') await cleanupStreamedConsumer(state.consumer, signal.reason);
    await requestDump?.fail(signal.reason, formatInboundStreamError(signal.reason));
    return { ok: true, body: { kind: 'none' }, offload: null };
  }

  // Finish dump upload before joining/parsing `pending` chunks, joining inline
  // text, or finalizing the stream parser and pack commit so dump compression
  // buffers are released first.
  await requestDump?.finish(bodyByteLength);

  if (bodyByteLength === 0) {
    if (state.kind === 'active') await cleanupStreamedConsumer(state.consumer);
    return { ok: true, body: { kind: 'none' }, offload: null };
  }

  if (state.kind === 'pending') {
    const chunks = state.chunks;
    state.chunks = [];
    return { ok: true, body: await format.finishPending(chunks, bodyByteLength), offload: null };
  }

  if (state.kind === 'invalid') {
    return { ok: true, body: format.invalidBody, offload: null };
  }

  return { ok: true, ...(await state.consumer.finish()) };
};

const createJsonBodyFormat = (
  signal: AbortSignal,
  auth: GatewayAuth,
  repo: Repo,
  fileStore: FileStore,
  spillSchema: JsonSpillSchema | undefined,
): StreamedBodyFormat => ({
  initialMode: spillSchema === undefined ? 'inline' : 'pending',
  invalidBody: { kind: 'invalid-json' },
  createInline: () => {
    const decoder = createTextBodyDecoder();
    return {
      session: null,
      feed: async chunk => decoder.push(chunk),
      finish: async () => ({ body: parseDecodedTextBody(decoder.finish()), offload: null }),
      abort: async () => {},
    };
  },
  createOffload: () => {
    const session = new InboundOffloadSession(auth.apiKey.id, repo, fileStore);
    const parser = createInboundJsonSpillParser({
      session,
      spillSchema: spillSchema!,
      auth,
      signal,
    });
    return createOffloadParserConsumer({
      session,
      parser,
      isParseError: err => err instanceof JsonStreamParseError,
      wrapResult: value => ({ kind: 'json', value }),
      invalidBody: { kind: 'invalid-json' },
    });
  },
  finishPending: async chunks => {
    const decoder = drainChunksIntoTextDecoder(chunks);
    return parseDecodedTextBody(decoder === null ? null : decoder.finish());
  },
});

const createMultipartBodyFormat = (
  signal: AbortSignal,
  contentType: string,
  auth: GatewayAuth,
  repo: Repo,
  fileStore: FileStore,
): StreamedBodyFormat => ({
  initialMode: extractMultipartBoundary(contentType) === null ? 'invalid' : 'pending',
  invalidBody: { kind: 'invalid-multipart' },
  createInline: () => {
    const parser = createMultipartStreamParser({ contentType, signal });
    return {
      session: null,
      async feed(chunk: Uint8Array): Promise<boolean> {
        try {
          await parser.feed(chunk);
          return true;
        } catch (err) {
          if (err instanceof MultipartParseError) return false;
          throw err;
        }
      },
      async finish(): Promise<InboundHttpBodyDecodedValue> {
        try {
          return { body: { kind: 'multipart', parts: await parser.finish() }, offload: null };
        } catch (err) {
          if (err instanceof MultipartParseError) {
            return { body: { kind: 'invalid-multipart' }, offload: null };
          }
          throw err;
        }
      },
      abort: async () => {},
    };
  },
  createOffload: () => {
    const session = new InboundOffloadSession(auth.apiKey.id, repo, fileStore);
    const parser = createInboundMultipartStreamParser({ session, contentType, signal });
    return createOffloadParserConsumer({
      session,
      parser,
      isParseError: err => err instanceof MultipartParseError,
      wrapResult: parts => ({ kind: 'multipart', parts }),
      invalidBody: { kind: 'invalid-multipart' },
    });
  },
  finishPending: async (chunks, totalBytes) => {
    const parts = await parseMultipartBytes(concatByteChunks(chunks, totalBytes), contentType);
    return parts === null ? { kind: 'invalid-multipart' } : { kind: 'multipart', parts };
  },
});

export const decodeInboundHttpBody = async (options: {
  readonly reader: StreamReader<Uint8Array, InboundHttpBodyReadError>;
  readonly headers: HttpHeaders;
  readonly dump: DumpAccumulator | null;
  readonly auth: GatewayAuth;
  readonly repo: Repo;
  readonly fileStore: FileStore;
  readonly signal: AbortSignal;
  readonly spillSchema?: JsonSpillSchema;
  readonly maxBodyBytes?: number;
}): Promise<InboundHttpBodyDecodeResult> => {
  const { reader, headers, dump, auth, repo, fileStore, signal, spillSchema, maxBodyBytes } = options;
  const declaredLength = parseDeclaredContentLength(getHeader(headers, 'content-length'));
  const contentType = getHeader(headers, 'content-type');
  const isMultipart = contentType !== undefined && isMultipartFormDataMediaType(contentType);
  const format = isMultipart
    ? createMultipartBodyFormat(signal, contentType, auth, repo, fileStore)
    : createJsonBodyFormat(signal, auth, repo, fileStore, spillSchema);

  return await readAndParseStreamedHttpBody(
    reader,
    declaredLength,
    contentType ?? '',
    dump,
    repo,
    signal,
    format,
    maxBodyBytes,
  );
};

type InboundWebSocketJsonDecodeResult =
  | {
    readonly ok: true;
    readonly value: unknown;
    readonly offload: InboundOffloadSession | null;
  }
  | {
    readonly ok: false;
    readonly cause: unknown;
  };

export const decodeInboundWebSocketJson = async (options: {
  readonly message: WebSocketMessage;
  readonly spillSchema: JsonSpillSchema;
  readonly auth: GatewayAuth;
  readonly repo: Repo;
  readonly fileStore: FileStore;
  readonly dump: DumpAccumulator | null;
  readonly signal: AbortSignal;
}): Promise<InboundWebSocketJsonDecodeResult> => {
  const { message, spillSchema, auth, repo, fileStore, dump, signal } = options;
  const shouldOffload = webSocketMessageUtf8ReachesThreshold(message, INBOUND_OFFLOAD_BODY_THRESHOLD_BYTES)
    && await isInboundOffloadEnabled(repo);

  let offload: InboundOffloadSession | null = null;
  let parser: ReturnType<typeof createInboundJsonSpillParser> | null = null;
  const requestDump = dump?.beginRequestBody('application/json') ?? null;
  let requestDumpFinished = false;

  const failResources = async (reason: unknown): Promise<void> => {
    if (parser !== null) await parser.abort(reason);
    if (offload !== null) await offload.discard(reason);
    if (requestDump !== null && !requestDumpFinished) {
      requestDumpFinished = true;
      await requestDump.fail(reason, formatInboundStreamError(reason));
    }
  };

  try {
    if (shouldOffload) {
      offload = new InboundOffloadSession(
        auth.apiKey.id,
        repo,
        fileStore,
        WEBSOCKET_INBOUND_PACK_STAGE_GRACE_MS,
      );
      parser = createInboundJsonSpillParser({
        session: offload,
        spillSchema,
        auth,
        signal,
      });
      let totalBytes = 0;
      for (const chunk of webSocketMessageUtf8Chunks(message)) {
        await parser.feed(chunk);
        await requestDump?.write(chunk);
        totalBytes += chunk.byteLength;
      }
      // Finish dump upload before finalizing the offload parser so dump
      // compression buffers are released first.
      if (requestDump !== null) {
        requestDumpFinished = true;
        await requestDump.finish(totalBytes);
      }
      const value = await parser.finish();
      const committed = await offload.commit();
      return { ok: true, value, offload: committed ? offload : null };
    }

    let value: unknown;
    try {
      value = parseJSONWithRawNumbers(webSocketMessageText(message));
    } catch (cause) {
      await failResources(cause);
      return { ok: false, cause };
    }
    if (requestDump !== null) {
      let totalBytes = 0;
      for (const chunk of webSocketMessageUtf8Chunks(message)) {
        await requestDump.write(chunk);
        totalBytes += chunk.byteLength;
      }
      requestDumpFinished = true;
      await requestDump.finish(totalBytes);
    }
    return { ok: true, value, offload: null };
  } catch (error) {
    await failResources(error);
    if (error instanceof JsonStreamParseError) {
      return { ok: false, cause: error };
    }
    throw error;
  }
};

export {
  webSocketMessageUtf8Chunks as webSocketMessageUtf8ChunksForTesting,
  webSocketMessageUtf8ReachesThreshold as webSocketMessageUtf8ReachesThresholdForTesting,
};
