import type { Context, Next } from 'hono';

import {
  createGatewayServices,
  filterResponseHeaders,
  serializeBufferedHttpResponseBody,
  toOwnedBytes,
  type DataPlaneWithUpstreamKind,
  type GatewayAuth,
  type GatewayServices,
  type HostErrorRenderer,
  type InboundHttpRequest,
  type InboundHttpRequestBody,
  type InboundHttpResponse,
} from '../pipelines/common/index.ts';
import {
  createInboundJsonSpillParser,
  INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES,
  InboundJsonOffloadSession,
  isInboundJsonOffloadEnabled,
} from './lib/inbound-json-offload.ts';
import { parseMultipartZeroCopy } from './lib/multipart.ts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import type { Repo } from '@floway-dev/gateway-repo';
import {
  apiKeyFromContext,
  authenticateDataPlaneRequest,
  backgroundSchedulerFromContext,
  clientSettingsFromContext,
  effectiveUpstreamIdsFromContext,
  gatewayRuntimeBindingsFromContext,
  getRuntimeLocation,
  userFromContext,
  type AuthedContext,
  type AuthFailure,
} from '@floway-dev/gateway-runtime';
import {
  JsonStreamParseError,
  type JsonSpillStreamParser,
} from '@floway-dev/json';
import {
  parseJSONWithRawNumbers,
  type JsonSpillSchema,
} from '@floway-dev/json-shared';
import {
  createHostScope,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type {
  BackgroundScheduler,
  FileStore,
} from '@floway-dev/platform';
import {
  isMultipartFormDataMediaType,
  serializeSseFrame,
  type HttpMultipartPart,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import { UpstreamContractError } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

const formatStreamError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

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

const parseDeclaredContentLength = (header: string | null): number | null => {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
};

type OffloadReadState = {
  readonly kind: 'offload';
  readonly session: InboundJsonOffloadSession;
  readonly parser: JsonSpillStreamParser;
};

type NonMultipartReadState =
  | { readonly kind: 'pending'; readonly spillSchema: JsonSpillSchema; chunks: Uint8Array[] }
  | { readonly kind: 'inline'; readonly decoder: TextBodyDecoder }
  | OffloadReadState
  | { readonly kind: 'invalid-json' };

const cleanupOffloadState = async (state: NonMultipartReadState, reason?: unknown): Promise<void> => {
  if (state.kind !== 'offload') return;
  await state.parser.abort(reason);
  await state.session.discard(reason);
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

const feedOffloadChunk = async (
  offloadState: OffloadReadState,
  chunk: Uint8Array,
): Promise<boolean> => {
  try {
    await offloadState.parser.feed(chunk);
    return true;
  } catch (err) {
    if (err instanceof JsonStreamParseError) {
      await cleanupOffloadState(offloadState, err);
      return false;
    }
    throw err;
  }
};

// Reads a non-multipart body in one pass alongside streaming dump capture.
// Routes without `spillSchema` decode inline immediately; routes with
// `spillSchema` hold raw chunks in `pending` until
// `INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES` is declared or received, so
// smaller bodies skip the `site_settings` lookup while larger chunked bodies
// can replay those chunks into `createInboundJsonSpillParser`.
const readAndParseNonMultipartHttpBody = async (
  rawBody: ReadableStream<Uint8Array>,
  declaredLength: number | null,
  signal: AbortSignal,
  contentType: string,
  dump: DumpAccumulator | null,
  auth: GatewayAuth,
  repo: Repo,
  fileStore: FileStore,
  spillSchema: JsonSpillSchema | undefined,
): Promise<{
  readonly body: InboundHttpRequestBody;
  readonly offload: InboundJsonOffloadSession | null;
}> => {
  const createOffloadState = (schema: JsonSpillSchema): OffloadReadState => {
    const session = new InboundJsonOffloadSession(auth.apiKey.id, repo, fileStore);
    const parser = createInboundJsonSpillParser({
      session,
      spillSchema: schema,
      auth,
      signal,
    });
    return { kind: 'offload', session, parser };
  };

  let state: NonMultipartReadState;
  if (spillSchema === undefined) {
    state = { kind: 'inline', decoder: createTextBodyDecoder() };
  } else if (declaredLength !== null && declaredLength >= INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES) {
    state = (await isInboundJsonOffloadEnabled(repo))
      ? createOffloadState(spillSchema)
      : { kind: 'inline', decoder: createTextBodyDecoder() };
  } else {
    state = { kind: 'pending', spillSchema, chunks: [] };
  }
  let bodyByteLength = 0;

  const requestDump = dump?.beginRequestBody(contentType) ?? null;
  const reader = rawBody.getReader();
  try {
    for (;;) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (err) {
        await cleanupOffloadState(state, err);
        await requestDump?.fail(err, formatStreamError(err));
        return { body: { kind: 'none' }, offload: null };
      }
      if (step.done) break;
      const value = step.value;
      if (value.byteLength === 0) continue;

      bodyByteLength += value.byteLength;
      await requestDump?.write(value);

      if (state.kind === 'pending') {
        state.chunks.push(value);
        if (bodyByteLength >= INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES) {
          const chunks = state.chunks;
          state.chunks = [];
          if (await isInboundJsonOffloadEnabled(repo)) {
            const offloadState = createOffloadState(state.spillSchema);
            state = offloadState;
            chunks.reverse();
            while (chunks.length > 0) {
              if (!(await feedOffloadChunk(offloadState, chunks.pop()!))) {
                chunks.length = 0;
                state = { kind: 'invalid-json' };
                break;
              }
            }
          } else {
            const decoder = drainChunksIntoTextDecoder(chunks);
            state = decoder === null ? { kind: 'invalid-json' } : { kind: 'inline', decoder };
          }
        }
      } else if (state.kind === 'inline') {
        if (!state.decoder.push(value)) {
          state = { kind: 'invalid-json' };
        }
      } else if (state.kind === 'offload') {
        if (!(await feedOffloadChunk(state, value))) {
          state = { kind: 'invalid-json' };
        }
      }
    }
  } catch (err) {
    await cleanupOffloadState(state, err);
    await requestDump?.fail(err, formatStreamError(err));
    throw err;
  } finally {
    reader.releaseLock();
  }

  // Finish dump upload before joining decoded text (`pending`/`inline`) or
  // finalizing the offload parser so dump compression buffers are released first.
  await requestDump?.finish(bodyByteLength);

  if (bodyByteLength === 0) {
    return { body: { kind: 'none' }, offload: null };
  }

  if (state.kind === 'pending') {
    const decoder = drainChunksIntoTextDecoder(state.chunks);
    return { body: parseDecodedTextBody(decoder === null ? null : decoder.finish()), offload: null };
  }

  if (state.kind === 'inline') {
    return { body: parseDecodedTextBody(state.decoder.finish()), offload: null };
  }

  if (state.kind === 'invalid-json') {
    return { body: { kind: 'invalid-json' }, offload: null };
  }

  try {
    const parsed = await state.parser.finish();
    const hasPack = await state.session.commit();
    return {
      body: { kind: 'json', value: parsed },
      offload: hasPack ? state.session : null,
    };
  } catch (err) {
    await cleanupOffloadState(state, err);
    if (err instanceof JsonStreamParseError) {
      return { body: { kind: 'invalid-json' }, offload: null };
    }
    throw err;
  }
};

// Reads a full inbound HTTP body into a Uint8Array (used for multipart
// payloads that require contiguous boundary scanning). `streamError` surfaces
// a client mid-upload abort as a non-null message for dump metadata.
const readRequestBody = async (c: Context): Promise<{ bytes: Uint8Array; readonly streamError: string | null }> => {
  if (c.req.raw.body === null) return { bytes: new Uint8Array(), streamError: null };
  try {
    return { bytes: new Uint8Array(await c.req.raw.arrayBuffer()), streamError: null };
  } catch (err) {
    return { bytes: new Uint8Array(), streamError: formatStreamError(err) };
  }
};

const readAndParseInboundHttpBody = async (
  c: Context,
  dump: DumpAccumulator | null,
  auth: GatewayAuth,
  bindings: ReturnType<typeof gatewayRuntimeBindingsFromContext>,
  spillSchema: JsonSpillSchema | undefined,
): Promise<{
  readonly body: InboundHttpRequestBody;
  readonly offload: InboundJsonOffloadSession | null;
}> => {
  const rawBody = c.req.raw.body;
  if (rawBody === null) return { body: { kind: 'none' }, offload: null };

  const contentType = c.req.raw.headers.get('content-type');
  if (contentType !== null && isMultipartFormDataMediaType(contentType)) {
    const { bytes, streamError } = await readRequestBody(c);
    await dump?.captureRequestBytes(bytes, contentType, streamError);
    return { body: await parseHttpRequestBody(bytes, contentType), offload: null };
  }

  return await readAndParseNonMultipartHttpBody(
    rawBody,
    parseDeclaredContentLength(c.req.raw.headers.get('content-length')),
    c.req.raw.signal,
    contentType ?? '',
    dump,
    auth,
    bindings.repo,
    bindings.fileStore,
    spillSchema,
  );
};

const fileToUploadedFile = async (file: File): Promise<UploadedFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});

export const parseHttpRequestBody = async (
  bytes: Uint8Array | null,
  contentType?: string | null,
): Promise<InboundHttpRequestBody> => {
  if (bytes === null || bytes.byteLength === 0) return { kind: 'none' };

  if (contentType !== undefined && contentType !== null && isMultipartFormDataMediaType(contentType)) {
    const fast = parseMultipartZeroCopy(bytes, contentType);
    if (fast.kind === 'ok') return { kind: 'multipart', parts: fast.parts };
    if (fast.kind === 'fallback') {
      try {
        const form = await new Response(toOwnedBytes(bytes), {
          headers: { 'content-type': contentType },
        }).formData();
        const parts: HttpMultipartPart[] = [];
        for (const [name, value] of form.entries()) {
          if (value instanceof File) {
            parts.push({
              name,
              ...(value.type ? { contentType: value.type } : {}),
              value: await fileToUploadedFile(value),
            });
          } else {
            parts.push({ name, value });
          }
        }
        return { kind: 'multipart', parts };
      } catch {
        return { kind: 'invalid-multipart' };
      }
    }
    return { kind: 'invalid-multipart' };
  }

  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes);
  } catch {
    return { kind: 'invalid-json' };
  }

  return parseDecodedTextBody(text);
};

const FLOWAY_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-floway-admin-key',
  'x-floway-session',
] as const;

const FLOWAY_AUTH_HEADER_SET: ReadonlySet<string> = new Set(FLOWAY_AUTH_HEADERS);

export const stripFlowayAuthHeaders = (headers: HttpHeaders): HttpHeaders =>
  filterHeaders(headers, name => !FLOWAY_AUTH_HEADER_SET.has(name.toLowerCase()));

export const webHeaderPairs = (headers: Headers): Array<[string, string]> => {
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => { pairs.push([name, value]); });
  return pairs;
};

// HTTP status codes that prohibit a response body (RFC 9110 §6.4.1).
// Enforced once at the HTTP host boundary.
const allowsBody = (status: number): boolean =>
  status !== 204 && status !== 205 && status !== 304 && (status < 100 || status >= 200);

export const renderBufferedInboundHttpResponse = (response: InboundHttpResponse): Response => {
  const { head, body } = response['inbound.http.response'];
  if (body.kind === 'sse') {
    throw new Error('renderHostError must return a buffered InboundHttpResponse');
  }
  const headers = headersToPlainEntries(head.headers);
  const allowedBytes = allowsBody(head.status) ? serializeBufferedHttpResponseBody(body) : null;
  return new Response(allowedBytes, {
    status: head.status,
    headers: new Headers(headers),
  });
};

export const createDataPlaneAuthMiddleware = (
  resolveRenderHostError: (c: AuthedContext) => HostErrorRenderer,
) => async (c: AuthedContext, next: Next): Promise<Response | undefined> => {
  let failure: AuthFailure | null;
  try {
    failure = await authenticateDataPlaneRequest(c);
  } catch (error) {
    return renderBufferedInboundHttpResponse(resolveRenderHostError(c)({ kind: 'panic', error }));
  }
  if (failure !== null) {
    return renderBufferedInboundHttpResponse(resolveRenderHostError(c)({ kind: 'authorization_failed', failure }));
  }
  await next();
};

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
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

type DumpWriteSnapshot = Parameters<DumpAccumulator['writeCaptured']>[0];

const schedulePostRequestWork = (
  runDump: (() => Promise<void>) | null,
  offload: InboundJsonOffloadSession | null,
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): void => {
  if (runDump === null && offload === null) return;
  const tracked = (async () => {
    // Drain pending host background work (detached workers, async stream
    // disposal, and cancelled calls) before finalizing dump archives and
    // discarding the temporary offload pack.
    await drainHost();
    try {
      await runDump?.();
    } finally {
      await offload?.discard();
    }
  })();
  tracked.then(undefined, () => {});
  waitUntil(tracked);
};

const submitPostRequestWrite = (
  dump: DumpAccumulator | null,
  buildSnapshot: () => DumpWriteSnapshot,
  offload: InboundJsonOffloadSession | null,
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): void => {
  const snapshot = dump === null ? null : buildSnapshot();
  const runDump = dump === null || snapshot === null
    ? null
    : async () => {
      try {
        await dump.writeCaptured(snapshot);
      } catch (error) {
        console.error('[dump] archive write failed:', error);
        throw error;
      }
    };
  schedulePostRequestWork(runDump, offload, drainHost, waitUntil);
};

const submitPostRequestDiscard = (
  dump: DumpAccumulator | null,
  offload: InboundJsonOffloadSession | null,
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): void => {
  const runDump = dump === null
    ? null
    : async () => {
      try {
        await dump.discard();
      } catch (error) {
        console.error('[dump] staged discard failed:', error);
      }
    };
  schedulePostRequestWork(runDump, offload, drainHost, waitUntil);
};

const launchInboundHttpCall = async (
  host: ReturnType<typeof createHostScope>,
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  c: AuthedContext,
  auth: GatewayAuth,
  startedAt: number,
  runtimeLocation: ReturnType<typeof getRuntimeLocation>,
  bindings: ReturnType<typeof gatewayRuntimeBindingsFromContext>,
  withUpstreamKind: GatewayServices['withUpstreamKind'],
  spillSchema: JsonSpillSchema | undefined,
  clientSignal: AbortSignal,
  onClientDisconnectRetained: () => void,
): Promise<{
  readonly call: Promise<InboundHttpResponse>;
  readonly dump: DumpAccumulator | null;
  readonly offload: InboundJsonOffloadSession | null;
}> => {
  // Inbound body reading, dump staging, and JSON parsing stay inside this inner
  // frame so `servePipelineHttp` retains only `{ call, dump, offload }` across
  // `await call`, keeping raw strings and parsed payloads eligible for GC immediately.
  const dump = auth.apiKey.dumpRetentionSeconds === null
    ? null
    : new DumpAccumulator(
        auth.apiKey,
        {
          method: c.req.method,
          path: c.req.path,
          headers: webHeaderPairs(c.req.raw.headers),
        },
        startedAt,
        {
          repo: bindings.repo,
          dumpStore: bindings.dumpStore,
          dumpBroker: bindings.dumpBroker,
        },
      );

  let offload: InboundJsonOffloadSession | null = null;
  try {
    const read = await readAndParseInboundHttpBody(c, dump, auth, bindings, spillSchema);
    offload = read.offload;

    const services = createGatewayServices({
      auth,
      startedAt,
      runtimeLocation,
      bindings: offload === null ? bindings : { ...bindings, fileStore: offload.fileStore },
      dump,
      clientSignal,
      onClientDisconnectRetained,
      ...(withUpstreamKind !== undefined ? { withUpstreamKind } : {}),
    });

    return {
      call: host.run(entry, {
        'inbound.http.url': c.req.url,
        'inbound.http.method': c.req.method,
        'inbound.http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
        'inbound.http.body': read.body,
      }, services),
      dump,
      offload,
    };
  } catch (error) {
    await offload?.discard(error);
    await dump?.discard().catch(discardErr => {
      console.error('[dump] staged discard failed:', discardErr);
    });
    throw error;
  }
};

export const servePipelineHttp = async (
  c: AuthedContext,
  options: {
    readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
    readonly renderHostError: HostErrorRenderer;
    readonly spillSchema?: JsonSpillSchema;
    readonly withUpstreamKind?: DataPlaneWithUpstreamKind;
  },
): Promise<Response> => {
  const startedAt = Date.now();
  const apiKey = apiKeyFromContext(c);
  const user = userFromContext(c);
  const auth: GatewayAuth = {
    user,
    apiKey,
    upstreamIds: effectiveUpstreamIdsFromContext(c),
    clientSettings: clientSettingsFromContext(c),
  };
  const bindings = gatewayRuntimeBindingsFromContext(c);
  const waitUntil = backgroundSchedulerFromContext(c);
  const runtimeLocation = getRuntimeLocation(c.req.raw);

  const withUpstreamKind = options.withUpstreamKind === undefined
    ? undefined
    : <T>(kind: string, fn: () => Promise<T>) => options.withUpstreamKind!(kind, bindings, fn);

  const inboundSignal = c.req.raw.signal;
  const clientAbortController = new AbortController();
  let clientDisconnectRetained = false;
  let onMidStreamInboundAbort: (() => void) | null = null;

  const onInboundAbort = (): void => {
    clientAbortController.abort(inboundSignal.reason);
    const handler = onMidStreamInboundAbort;
    onMidStreamInboundAbort = null;
    handler?.();
  };
  if (inboundSignal.aborted) {
    onInboundAbort();
  } else {
    inboundSignal.addEventListener('abort', onInboundAbort, { once: true });
  }

  const cleanupInboundAbort = (): void => {
    onMidStreamInboundAbort = null;
    inboundSignal.removeEventListener('abort', onInboundAbort);
  };

  const host = createHostScope({
    signal: clientAbortController.signal,
    waitUntil,
  });

  const submitPreHeadDisconnectPostWork = (
    requestDump: DumpAccumulator | null,
    requestOffload: InboundJsonOffloadSession | null,
  ): void => {
    if (clientDisconnectRetained) {
      submitPostRequestWrite(requestDump, () => ({
        status: 499,
        headers: [],
        rawCaptured: false,
        streamed: false,
        bytes: new Uint8Array(0),
        payloadBytes: 0,
        streamError: null,
      }), requestOffload, () => host.drainBackground(), waitUntil);
    } else {
      submitPostRequestDiscard(requestDump, requestOffload, () => host.drainBackground(), waitUntil);
    }
  };

  let call: Promise<InboundHttpResponse> | null = null;
  let dump: DumpAccumulator | null = null;
  let offload: InboundJsonOffloadSession | null = null;
  let res: InboundHttpResponse;
  try {
    ({ call, dump, offload } = await launchInboundHttpCall(
      host,
      options.entry,
      c,
      auth,
      startedAt,
      runtimeLocation,
      bindings,
      withUpstreamKind,
      options.spillSchema,
      clientAbortController.signal,
      () => { clientDisconnectRetained = true; },
    ));
    res = await call;
  } catch (error) {
    cleanupInboundAbort();
    if (call !== null) host.cancel(call);
    host.close();

    // Client disconnect before response headers: terminate cleanly without
    // synthesizing a panic response or archiving a panic dump.
    if (clientAbortController.signal.aborted) {
      submitPreHeadDisconnectPostWork(dump, offload);
      return new Response(null, { status: 499 });
    }

    const panicRes = options.renderHostError({ kind: 'panic', error });
    const { head: panicHead, body: panicBody } = panicRes['inbound.http.response'];
    if (panicBody.kind === 'sse') {
      throw new Error('renderHostError must return a buffered InboundHttpResponse');
    }

    const panicHeaders = headersToPlainEntries(panicHead.headers);
    if (error instanceof UpstreamContractError && error.headers !== undefined) {
      panicHeaders.push(
        ...headersToPlainEntries(filterResponseHeaders(error.headers, { stripContentType: true })),
      );
    }
    const allowedBytes = allowsBody(panicHead.status)
      ? serializeBufferedHttpResponseBody(panicBody)
      : null;

    if (dump !== null) {
      dump.failed(error);
    }
    submitPostRequestWrite(dump, () => {
      const capturedBytes = allowedBytes ?? new Uint8Array(0);
      return {
        status: panicHead.status,
        headers: panicHeaders,
        rawCaptured: true,
        streamed: false,
        bytes: capturedBytes,
        payloadBytes: capturedBytes.byteLength,
        streamError: null,
      };
    }, offload, () => host.drainBackground(), waitUntil);

    return new Response(allowedBytes, {
      status: panicHead.status,
      headers: new Headers(panicHeaders),
    });
  }

  if (clientAbortController.signal.aborted) {
    cleanupInboundAbort();
    // Cancelling the call aborts its child signal and discards any transferred
    // resources (including an unopened SSE stream) in abort-first order.
    host.cancel(call);
    host.close();
    submitPreHeadDisconnectPostWork(dump, offload);
    return new Response(null, { status: 499 });
  }

  const { head, body } = res['inbound.http.response'];
  const { status, headers } = head;
  const wireLines = headersToPlainEntries(headers);
  const responseHeaders = new Headers(wireLines);

  if (body.kind !== 'sse') {
    cleanupInboundAbort();
    host.cancel(call);
    host.close();

    const allowedBytes = allowsBody(status) ? serializeBufferedHttpResponseBody(body) : null;
    submitPostRequestWrite(dump, () => {
      const capturedBytes = allowedBytes ?? new Uint8Array(0);
      return {
        status,
        headers: wireLines,
        rawCaptured: true,
        streamed: false,
        bytes: capturedBytes,
        payloadBytes: capturedBytes.byteLength,
        streamError: null,
      };
    }, offload, () => host.drainBackground(), waitUntil);
    return new Response(allowedBytes, { status, headers: responseHeaders });
  }

  if (!allowsBody(status)) {
    cleanupInboundAbort();
    // Cancelling the call aborts its child signal before discarding `body.stream`.
    host.cancel(call);
    host.close();
    submitPostRequestWrite(dump, () => ({
      status,
      headers: wireLines,
      rawCaptured: true,
      streamed: false,
      bytes: new Uint8Array(0),
      payloadBytes: 0,
      streamError: null,
    }), offload, () => host.drainBackground(), waitUntil);
    return new Response(null, { status, headers: responseHeaders });
  }

  const reader = host.open(body.stream);
  const capturedChunks: Uint8Array[] = [];
  let totalBytes = 0;
  let streamError: string | null = null;
  let tornDown = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const closeStreamController = (): void => {
    if (streamController === null) return;
    const controller = streamController;
    streamController = null;
    try {
      controller.close();
    } catch {
      // Stream is already closed, errored, or cancelling.
    }
  };

  const teardown = (): void => {
    tornDown = true;
    cleanupInboundAbort();
    // Cancel the call before discarding the reader so every producer under its
    // child signal observes `signal.aborted === true` before drain-to-EOF runs.
    host.cancel(call);
    reader.discard();
    host.close();
    submitPostRequestWrite(dump, () => ({
      status,
      headers: wireLines,
      rawCaptured: true,
      streamed: true,
      bytes: concatChunks(capturedChunks, totalBytes),
      encoding: 'utf8',
      payloadBytes: totalBytes,
      streamError,
    }), offload, () => host.drainBackground(), waitUntil);
    capturedChunks.length = 0;
  };

  onMidStreamInboundAbort = () => {
    if (!clientDisconnectRetained) {
      streamError = 'Stream aborted';
    }
    closeStreamController();
    teardown();
  };

  // Tap response chunks inside a single ReadableStream (no `response.body.tee()`).
  const readable = new ReadableStream<Uint8Array>({
    start: controller => {
      streamController = controller;
    },
    pull: async controller => {
      try {
        while (true) {
          const step = await reader.next();
          if (tornDown) return;
          if (step.done) {
            streamController = null;
            teardown();
            controller.close();
            return;
          }
          const item = step.value;
          if (!item.ok) {
            streamError = 'Stream aborted';
            streamController = null;
            teardown();
            controller.close();
            return;
          }
          const chunk = textEncoder.encode(serializeSseFrame(item.value));
          if (chunk.byteLength === 0) continue;
          if (dump !== null) {
            capturedChunks.push(chunk.slice());
            totalBytes += chunk.byteLength;
          }
          controller.enqueue(chunk);
          return;
        }
      } catch (error) {
        if (tornDown) return;
        streamError = error instanceof Error ? error.message : String(error);
        dump?.failed(error);
        streamController = null;
        teardown();
        controller.error(error);
      }
    },
    cancel: reason => {
      streamController = null;
      if (tornDown) return;
      clientAbortController.abort(reason);
      if (!clientDisconnectRetained) {
        streamError = reason instanceof Error
          ? reason.message
          : reason !== undefined
            ? String(reason)
            : 'Client cancelled response stream';
      }
      teardown();
    },
  }, { highWaterMark: 0 });

  return new Response(readable, { status, headers: responseHeaders });
};
