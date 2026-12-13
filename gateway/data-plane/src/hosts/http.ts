import type { Context, Next } from 'hono';

import {
  createJsonSpillStreamParser,
  JsonStreamParseError,
} from './json-spill-stream.ts';
import { parseMultipartZeroCopy } from './multipart.ts';
import {
  createGatewayServices,
  filterResponseHeaders,
  responsesPrefixHashKeyFor,
  serializeBufferedHttpResponseBody,
  toOwnedBytes,
  type GatewayAuth,
  type GatewayServices,
  type HostErrorRenderer,
  type InboundHttpRequest,
  type InboundHttpResponse,
  type InboundJsonSpillOptions,
} from '../pipelines/common/index.ts';
import type { PreparedDumpRequestBody } from '@floway-dev/gateway-contracts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import {
  makeInboundOpenAIResponsesBlobFileKey,
  SPILLED_FILE_STAGE_GRACE_MS,
} from '@floway-dev/gateway-repo';
import {
  apiKeyFromContext,
  authenticateRequest,
  backgroundSchedulerFromContext,
  clientSettingsFromContext,
  effectiveUpstreamIdsFromContext,
  gatewayRuntimeBindingsFromContext,
  getRuntimeLocation,
  userFromContext,
  type AuthedContext,
  type AuthFailure,
  type GatewayRuntimeBindings,
} from '@floway-dev/gateway-runtime';
import {
  createHostScope,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { sha256Hex, type BackgroundScheduler } from '@floway-dev/platform';
import {
  isMultipartFormDataMediaType,
  parseJSONWithRawNumbers,
  serializeSseFrame,
  type ExternalBlobEncoding,
  type HttpMultipartPart,
  type HttpRequestBody,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import { UpstreamContractError } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

const normalizeStreamError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

// Inbound body bytes read once at the HTTP host boundary so both payload
// parsing and dump archival observe the exact same buffer. `streamError`
// surfaces a client mid-upload abort as a non-null message for dump metadata.
const readRequestBody = async (c: Context): Promise<{ bytes: Uint8Array; readonly streamError: string | null }> => {
  if (c.req.raw.body === null) return { bytes: new Uint8Array(), streamError: null };
  try {
    return { bytes: new Uint8Array(await c.req.raw.arrayBuffer()), streamError: null };
  } catch (err) {
    return { bytes: new Uint8Array(), streamError: normalizeStreamError(err) };
  }
};

const fileToUploadedFile = async (file: File): Promise<UploadedFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});

export const parseHttpRequestBody = async (
  bytes: Uint8Array | null,
  contentType?: string | null,
): Promise<HttpRequestBody> => {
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
          parts.push({
            name,
            value: value instanceof File ? await fileToUploadedFile(value) : value,
          });
        }
        return { kind: 'multipart', parts };
      } catch {
        return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
      }
    }
    return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
  }

  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes);
  } catch {
    return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
  }

  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      return { kind: 'json', value: parseJSONWithRawNumbers(trimmed) };
    } catch {
      // Malformed JSON falls through to text so endpoints emit protocol-native 400 errors.
    }
  }

  return { kind: 'text', text };
};

const FLOWAY_AUTH_HEADERS = [
  'authorization',
  'x-api-key',
  'x-goog-api-key',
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
    failure = await authenticateRequest(c, { allowSession: false });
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

const submitDumpWrite = (
  dump: DumpAccumulator,
  snapshot: Parameters<DumpAccumulator['writeCaptured']>[0],
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): void => {
  const tracked = (async () => {
    await drainHost();
    await dump.writeCaptured(snapshot);
  })().catch(error => {
    console.error('[dump] archive write failed:', error);
    throw error;
  });
  tracked.then(undefined, () => {});
  waitUntil(tracked);
};

const launchInboundHttpCall = async (
  host: ReturnType<typeof createHostScope>,
  entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
  c: AuthedContext,
  requestBody: { bytes: Uint8Array; readonly streamError: string | null },
  services: GatewayServices,
): Promise<{ readonly call: Promise<InboundHttpResponse> }> => {
  // Inbound body bytes and parsed payloads must be constructed and released
  // inside this inner frame so `servePipelineHttp` retains only the `call`
  // handle across `await call`, keeping request buffers eligible for GC.
  const rawBytes: Uint8Array | null = c.req.raw.body === null ? null : requestBody.bytes;
  requestBody.bytes = EMPTY_BYTES;
  const parsedBody = await parseHttpRequestBody(rawBytes, c.req.raw.headers.get('content-type'));
  return {
    call: host.run(entry, {
      'inbound.http.url': c.req.url,
      'inbound.http.method': c.req.method,
      'inbound.http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
      'inbound.http.body': parsedBody,
    }, services),
  };
};

interface InboundSpillTracker {
  readonly allocateStagedKey: (encoding: ExternalBlobEncoding) => Promise<string>;
  readonly discardStagedKey: (fileKey: string) => Promise<void>;
  readonly hasStagedKeys: () => boolean;
  readonly cleanupUnadopted: () => Promise<void>;
}

const createInboundSpillTracker = (
  apiKeyId: string,
  bindings: GatewayRuntimeBindings,
): InboundSpillTracker => {
  const requestId = crypto.randomUUID();
  const stagedKeys: string[] = [];
  let apiKeyHashPromise: Promise<string> | null = null;
  let sequence = 0;

  const deleteClaimedKeys = async (keys: readonly string[]): Promise<void> => {
    if (keys.length === 0) return;
    const token = crypto.randomUUID();
    const claimed = await bindings.repo.spilledFiles.claimStagedKeys(token, keys, Date.now());
    if (claimed.length === 0) return;
    await bindings.fileStore.deleteKeys(claimed);
    await bindings.repo.spilledFiles.acknowledge(token);
  };

  return {
    async allocateStagedKey(encoding: ExternalBlobEncoding): Promise<string> {
      apiKeyHashPromise ??= sha256Hex(textEncoder.encode(apiKeyId));
      const fileKey = makeInboundOpenAIResponsesBlobFileKey(await apiKeyHashPromise, encoding);
      const seq = sequence;
      sequence += 1;
      await bindings.repo.spilledFiles.stageInboundBlob(
        fileKey,
        apiKeyId,
        requestId,
        seq,
        Date.now() + SPILLED_FILE_STAGE_GRACE_MS,
      );
      stagedKeys.push(fileKey);
      return fileKey;
    },
    async discardStagedKey(fileKey: string): Promise<void> {
      const idx = stagedKeys.indexOf(fileKey);
      if (idx !== -1) stagedKeys.splice(idx, 1);
      await deleteClaimedKeys([fileKey]);
    },
    hasStagedKeys: () => stagedKeys.length > 0,
    async cleanupUnadopted(): Promise<void> {
      if (stagedKeys.length === 0) return;
      const keys = stagedKeys.splice(0);
      await deleteClaimedKeys(keys);
    },
  };
};

type StreamingInboundLaunchResult =
  | { readonly kind: 'ok'; readonly call: Promise<InboundHttpResponse>; readonly dump: DumpAccumulator | null }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'panic'; readonly error: unknown; readonly dump: DumpAccumulator | null };

const launchStreamingInboundJsonCall = async (args: {
  readonly host: ReturnType<typeof createHostScope>;
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly c: AuthedContext;
  readonly auth: GatewayAuth;
  readonly startedAt: number;
  readonly runtimeLocation: string;
  readonly bindings: GatewayRuntimeBindings;
  readonly spillTracker: InboundSpillTracker;
  readonly spillOptions: InboundJsonSpillOptions;
  readonly inboundSignal: AbortSignal;
}): Promise<StreamingInboundLaunchResult> => {
  const {
    host,
    entry,
    c,
    auth,
    startedAt,
    runtimeLocation,
    bindings,
    spillTracker,
    spillOptions,
    inboundSignal,
  } = args;

  const bodyStream = c.req.raw.body!;
  const dumpEnabled = auth.apiKey.dumpRetentionSeconds !== null;

  let dumpWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let dumpWriterReleased = false;
  let preparedRequestBody: Promise<PreparedDumpRequestBody> | null = null;
  let dumpWriteFailed = false;
  if (dumpEnabled) {
    const dumpTransform = new TransformStream<Uint8Array, Uint8Array>(
      undefined,
      { highWaterMark: 1 },
      { highWaterMark: 0 },
    );
    const activeDumpWriter = dumpTransform.writable.getWriter();
    dumpWriter = activeDumpWriter;
    preparedRequestBody = bindings.dumpStore.prepareRequestBody(dumpTransform.readable);
    void preparedRequestBody.catch(error => {
      dumpWriteFailed = true;
      if (!dumpWriterReleased) void activeDumpWriter.abort(error).catch(() => {});
    });
  }

  const parser = createJsonSpillStreamParser({
    fileStore: bindings.fileStore,
    polyHashKey: responsesPrefixHashKeyFor(auth),
    allocateStagedKey: spillTracker.allocateStagedKey,
    discardStagedKey: spillTracker.discardStagedKey,
    ...(spillOptions.allowedRootKeys !== undefined ? { allowedRootKeys: spillOptions.allowedRootKeys } : {}),
    signal: inboundSignal,
  });

  const buildDump = (bodyByteLength: number, streamError: string | null): DumpAccumulator | null =>
    preparedRequestBody === null
      ? null
      : new DumpAccumulator(
          auth.apiKey,
          {
            method: c.req.method,
            path: c.req.path,
            headers: webHeaderPairs(c.req.raw.headers),
            bodyByteLength,
            streamError,
          },
          preparedRequestBody,
          startedAt,
          {
            repo: bindings.repo,
            dumpStore: bindings.dumpStore,
            dumpBroker: bindings.dumpBroker,
          },
        );

  const reader = bodyStream.getReader();
  const abortState: { cancel: Promise<void> | null } = { cancel: null };
  const onInboundAbort = (): void => {
    abortState.cancel = reader.cancel(inboundSignal.reason).catch(() => {});
  };
  if (inboundSignal.aborted) {
    onInboundAbort();
  } else {
    inboundSignal.addEventListener('abort', onInboundAbort, { once: true });
  }
  let totalBytes = 0;
  let streamError: string | null = null;
  let parseError = false;
  let infraError: { readonly value: unknown } | null = null;

  try {
    for (;;) {
      if (inboundSignal.aborted) {
        await parser.abort(inboundSignal.reason);
        await reader.cancel(inboundSignal.reason).catch(() => {});
        break;
      }

      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (err) {
        await parser.abort(err);
        if (inboundSignal.aborted) break;
        streamError = normalizeStreamError(err);
        break;
      }

      if (step.done) break;
      const chunk = step.value;
      if (chunk.byteLength === 0) continue;
      totalBytes += chunk.byteLength;

      // Feed dump gzip capture in lockstep with JSON spill parsing so multi-MB
      // requests never buffer a full raw copy in RAM.
      const dumpWrite = dumpWriter !== null && !dumpWriteFailed
        ? dumpWriter.write(chunk).catch(() => { dumpWriteFailed = true; })
        : null;

      if (!parseError) {
        try {
          await parser.feed(chunk);
        } catch (err) {
          if (err instanceof JsonStreamParseError) {
            parseError = true;
            if (dumpWriter === null || dumpWriteFailed) {
              await reader.cancel().catch(() => {});
              break;
            }
          } else {
            infraError = { value: err };
            await parser.abort(err);
            await reader.cancel(err).catch(() => {});
            if (dumpWrite !== null) await dumpWrite;
            break;
          }
        }
      }
      if (dumpWrite !== null) await dumpWrite;
      if (parseError && dumpWriteFailed) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    inboundSignal.removeEventListener('abort', onInboundAbort);
    if (abortState.cancel !== null) await abortState.cancel;
    reader.releaseLock();
  }

  if (inboundSignal.aborted) {
    await parser.abort(inboundSignal.reason);
    if (dumpWriter !== null) {
      try {
        await dumpWriter.abort(inboundSignal.reason).catch(() => {});
      } finally {
        dumpWriterReleased = true;
        dumpWriter.releaseLock();
      }
    }
    return { kind: 'aborted' };
  }

  if (dumpWriter !== null) {
    try {
      if (!dumpWriteFailed) {
        if (streamError !== null) {
          await dumpWriter.abort(new Error(streamError)).catch(() => {});
          preparedRequestBody = bindings.dumpStore.prepareRequestBody(EMPTY_BYTES);
          void preparedRequestBody.catch(() => {});
        } else {
          await dumpWriter.close().catch(() => {});
        }
      }
    } finally {
      dumpWriterReleased = true;
      dumpWriter.releaseLock();
    }
  }

  const dump = buildDump(streamError !== null ? 0 : totalBytes, streamError);

  if (infraError !== null) {
    return { kind: 'panic', error: infraError.value, dump };
  }

  let parsedBody: HttpRequestBody;
  if (streamError !== null || totalBytes === 0) {
    parsedBody = { kind: 'none' };
  } else if (parseError) {
    parsedBody = { kind: 'text', text: '' };
  } else {
    try {
      parsedBody = { kind: 'json', value: await parser.finish() };
    } catch (err) {
      if (inboundSignal.aborted) {
        return { kind: 'aborted' };
      }
      if (err instanceof JsonStreamParseError) {
        parsedBody = { kind: 'text', text: '' };
      } else {
        return { kind: 'panic', error: err, dump };
      }
    }
  }

  const services = createGatewayServices({
    auth,
    startedAt,
    runtimeLocation,
    bindings,
    dump,
  });

  return {
    kind: 'ok',
    call: host.run(entry, {
      'inbound.http.url': c.req.url,
      'inbound.http.method': c.req.method,
      'inbound.http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
      'inbound.http.body': parsedBody,
    }, services),
    dump,
  };
};

const renderPanicHttpResponse = (
  error: unknown,
  renderHostError: HostErrorRenderer,
  dump: DumpAccumulator | null,
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): Response => {
  const panicRes = renderHostError({ kind: 'panic', error });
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
    const capturedBytes = allowedBytes ?? new Uint8Array(0);
    submitDumpWrite(dump, {
      status: panicHead.status,
      headers: panicHeaders,
      rawCaptured: true,
      streamed: false,
      bytes: capturedBytes,
      payloadBytes: capturedBytes.byteLength,
      streamError: null,
    }, drainHost, waitUntil);
  }

  return new Response(allowedBytes, {
    status: panicHead.status,
    headers: new Headers(panicHeaders),
  });
};

export const servePipelineHttp = async (
  c: AuthedContext,
  options: {
    readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
    readonly renderHostError: HostErrorRenderer;
    readonly inboundJsonSpill?: InboundJsonSpillOptions;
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
  const inboundSignal = c.req.raw.signal;
  const contentType = c.req.raw.headers.get('content-type');
  const useStreamingJsonSpill = options.inboundJsonSpill !== undefined
    && c.req.raw.body !== null
    && !(contentType !== null && isMultipartFormDataMediaType(contentType));

  const host = createHostScope({
    signal: inboundSignal,
    waitUntil,
  });

  let call: Promise<InboundHttpResponse>;
  let dump: DumpAccumulator | null;
  let spillTracker: InboundSpillTracker | null = null;

  const scheduleUnadoptedSpillCleanup = (): void => {
    if (!spillTracker?.hasStagedKeys()) return;
    const tracker = spillTracker;
    const tracked = (async () => {
      await host.drainBackground();
      await tracker.cleanupUnadopted();
    })().catch(error => {
      console.error('[inbound-spill] staged file cleanup failed:', error);
      throw error;
    });
    tracked.then(undefined, () => {});
    waitUntil(tracked);
  };

  if (useStreamingJsonSpill) {
    spillTracker = createInboundSpillTracker(apiKey.id, bindings);
    const launched = await launchStreamingInboundJsonCall({
      host,
      entry: options.entry,
      c,
      auth,
      startedAt,
      runtimeLocation,
      bindings,
      spillTracker,
      spillOptions: options.inboundJsonSpill!,
      inboundSignal,
    });
    if (launched.kind === 'aborted') {
      host.close();
      scheduleUnadoptedSpillCleanup();
      return new Response(null, { status: 499 });
    }
    if (launched.kind === 'panic') {
      host.close();
      scheduleUnadoptedSpillCleanup();
      return renderPanicHttpResponse(
        launched.error,
        options.renderHostError,
        launched.dump,
        () => host.drainBackground(),
        waitUntil,
      );
    }
    call = launched.call;
    dump = launched.dump;
  } else {
    const requestBody = await readRequestBody(c);
    dump = apiKey.dumpRetentionSeconds === null
      ? null
      : new DumpAccumulator(
          apiKey,
          {
            method: c.req.method,
            path: c.req.path,
            headers: webHeaderPairs(c.req.raw.headers),
            bodyByteLength: requestBody.bytes.byteLength,
            streamError: requestBody.streamError,
          },
          requestBody.bytes,
          startedAt,
          {
            repo: bindings.repo,
            dumpStore: bindings.dumpStore,
            dumpBroker: bindings.dumpBroker,
          },
        );
    const services = createGatewayServices({
      auth,
      startedAt,
      runtimeLocation,
      bindings,
      dump,
    });
    ({ call } = await launchInboundHttpCall(host, options.entry, c, requestBody, services));
  }

  let res: InboundHttpResponse;
  try {
    res = await call;
  } catch (error) {
    host.cancel(call);
    host.close();
    scheduleUnadoptedSpillCleanup();

    // Client disconnect before response headers: terminate cleanly without
    // synthesizing a panic response or archiving a panic dump.
    if (inboundSignal.aborted) {
      return new Response(null, { status: 499 });
    }

    return renderPanicHttpResponse(
      error,
      options.renderHostError,
      dump,
      () => host.drainBackground(),
      waitUntil,
    );
  }

  if (inboundSignal.aborted) {
    // Cancelling the call aborts its child signal and discards any transferred
    // resources (including an unopened SSE stream) in abort-first order.
    host.cancel(call);
    host.close();
    scheduleUnadoptedSpillCleanup();
    return new Response(null, { status: 499 });
  }

  const { head, body } = res['inbound.http.response'];
  const { status, headers } = head;
  const wireLines = headersToPlainEntries(headers);
  const responseHeaders = new Headers(wireLines);

  if (body.kind !== 'sse') {
    host.cancel(call);
    host.close();
    scheduleUnadoptedSpillCleanup();

    const allowedBytes = allowsBody(status) ? serializeBufferedHttpResponseBody(body) : null;
    if (dump !== null) {
      const capturedBytes = allowedBytes ?? new Uint8Array(0);
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        streamed: false,
        bytes: capturedBytes,
        payloadBytes: capturedBytes.byteLength,
        streamError: null,
      }, () => host.drainBackground(), waitUntil);
    }
    return new Response(allowedBytes, { status, headers: responseHeaders });
  }

  if (!allowsBody(status)) {
    // Cancelling the call aborts its child signal before discarding `body.stream`.
    host.cancel(call);
    host.close();
    scheduleUnadoptedSpillCleanup();
    if (dump !== null) {
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        streamed: false,
        bytes: new Uint8Array(0),
        payloadBytes: 0,
        streamError: null,
      }, () => host.drainBackground(), waitUntil);
    }
    return new Response(null, { status, headers: responseHeaders });
  }

  const reader = host.open(body.stream);
  const capturedChunks: Uint8Array[] = [];
  let totalBytes = 0;
  let streamError: string | null = null;
  let tornDown = false;

  const teardown = (): void => {
    if (tornDown) return;
    tornDown = true;
    // Cancel the call before discarding the reader so every upstream producer
    // observes `signal.aborted === true` before drain-to-EOF runs.
    host.cancel(call);
    reader.discard();
    host.close();
    scheduleUnadoptedSpillCleanup();
    if (dump !== null) {
      const bytes = concatChunks(capturedChunks, totalBytes);
      capturedChunks.length = 0;
      submitDumpWrite(dump, {
        status,
        headers: wireLines,
        rawCaptured: true,
        streamed: true,
        bytes,
        payloadBytes: totalBytes,
        streamError,
      }, () => host.drainBackground(), waitUntil);
    }
  };

  // Tap response chunks inside a single ReadableStream (no `response.body.tee()`).
  const readable = new ReadableStream<Uint8Array>({
    pull: async controller => {
      try {
        while (true) {
          const step = await reader.next();
          if (step.done) {
            teardown();
            controller.close();
            return;
          }
          const item = step.value;
          if (!item.ok) {
            streamError = 'Stream aborted';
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
        streamError = error instanceof Error ? error.message : String(error);
        if (!tornDown && !inboundSignal.aborted) {
          dump?.failed(error);
        }
        teardown();
        controller.error(error);
      }
    },
    cancel: reason => {
      streamError ??= reason instanceof Error
        ? reason.message
        : reason !== undefined
          ? String(reason)
          : 'Client cancelled response stream';
      teardown();
    },
  }, { highWaterMark: 0 });

  return new Response(readable, { status, headers: responseHeaders });
};
