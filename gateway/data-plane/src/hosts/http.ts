import type { Context, Next } from 'hono';

import {
  createGatewayServices,
  filterResponseHeaders,
  responsesContentHasherFor,
  serializeBufferedHttpResponseBody,
  toOwnedBytes,
  type DataPlaneWithUpstreamKind,
  type GatewayAuth,
  type GatewayServices,
  type HostErrorRenderer,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../pipelines/common/index.ts';
import { parseMultipartZeroCopy } from './multipart.ts';
import { resolveOffloadLargeRequestFields } from '@floway-dev/gateway-contracts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import {
  OPENAI_RESPONSES_NON_SPILLED_KEYS,
  SPILLED_FILE_STAGE_GRACE_MS,
  type Repo,
} from '@floway-dev/gateway-repo';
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
  createJsonSpillStreamParser,
  JsonStreamParseError,
  type JsonSpillStreamParser,
} from '@floway-dev/json';
import { parseJSONWithRawNumbers, type ExternalBlobEncoding } from '@floway-dev/json-shared';
import {
  createHostScope,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  getRuntimeKind,
  sha256Hex,
  type BackgroundScheduler,
  type FileStore,
} from '@floway-dev/platform';
import {
  isMultipartFormDataMediaType,
  serializeSseFrame,
  type HttpMultipartPart,
  type HttpRequestBody,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import { UpstreamContractError } from '@floway-dev/upstream';

// Body gate keeps ordinary pure-text traffic on native `JSON.parse()` with zero
// storage I/O; leaf threshold targets large embedded media/attachments while
// keeping ordinary text and tool outputs inline; blob cap bounds worst-case
// per-request storage/DB subrequests (D1 staging + R2 put + egress R2 get +
// optional D1 adoption + batched delete) safely below Cloudflare Workers Free's
// 1,000 internal-service subrequest limit (Paid defaults to 10,000).
// https://developers.cloudflare.com/workers/platform/limits/#subrequests
const INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES = 4 * 1024 * 1024;
const INBOUND_JSON_OFFLOAD_LEAF_THRESHOLD_BYTES = 128 * 1024;
const INBOUND_JSON_OFFLOAD_MAX_BLOBS = 200;
const INBOUND_JSON_BLOB_FILE_ROOT = 'inbound-json-blobs/v1/';

// Keys kept inline during inbound HTTP JSON offloading across all protocols
// because downstream argument parsing and affinity/thinking-signature
// unwrapping require plain strings directly.
const INBOUND_JSON_NON_SPILLED_KEYS: ReadonlySet<string> = new Set([
  ...OPENAI_RESPONSES_NON_SPILLED_KEYS,
  'signature',
  'thoughtSignature',
]);

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

const formatStreamError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

const createTextBodyDecoder = () => {
  const parts: string[] = [];
  const fatal = new TextDecoder('utf-8', { fatal: true });
  let forgiving: TextDecoder | null = null;
  return {
    push(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;
      if (forgiving === null) {
        try {
          const decoded = fatal.decode(chunk, { stream: true });
          if (decoded.length > 0) parts.push(decoded);
          return;
        } catch {
          forgiving = new TextDecoder('utf-8', { ignoreBOM: parts.length > 0 });
        }
      }
      const decoded = forgiving.decode(chunk, { stream: true });
      if (decoded.length > 0) parts.push(decoded);
    },
    finish(): { readonly text: string; readonly validUtf8: boolean } {
      if (forgiving === null) {
        try {
          const tail = fatal.decode();
          if (tail.length > 0) parts.push(tail);
        } catch {
          forgiving = new TextDecoder('utf-8', { ignoreBOM: parts.length > 0 });
          parts.push('\uFFFD');
        }
      } else {
        const tail = forgiving.decode();
        if (tail.length > 0) parts.push(tail);
      }
      const text = parts.join('');
      parts.length = 0;
      return { text, validUtf8: forgiving === null };
    },
  };
};

type TextBodyDecoder = ReturnType<typeof createTextBodyDecoder>;

const parseDecodedTextBody = (text: string, validUtf8: boolean): HttpRequestBody => {
  if (!validUtf8) return { kind: 'text', text };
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

const parseDeclaredContentLength = (header: string | null): number | null => {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
};

class InboundJsonOffloadSession {
  private readonly requestId = crypto.randomUUID();
  private apiKeyHashPromise: Promise<string> | null = null;
  private sequence = 0;
  private readonly stagedKeys: string[] = [];

  constructor(
    private readonly apiKeyId: string,
    private readonly repo: Repo,
    private readonly fileStore: FileStore,
  ) {}

  private getApiKeyHash(): Promise<string> {
    this.apiKeyHashPromise ??= sha256Hex(textEncoder.encode(this.apiKeyId));
    return this.apiKeyHashPromise;
  }

  async allocateFileKey(encoding: ExternalBlobEncoding): Promise<string> {
    const seq = this.sequence;
    this.sequence += 1;
    const apiKeyHash = await this.getApiKeyHash();
    const ext = encoding === 'base64-binary' ? 'bin' : 'txt';
    const fileKey = `${INBOUND_JSON_BLOB_FILE_ROOT}${apiKeyHash}/${this.requestId}/${seq}.${ext}`;
    await this.repo.spilledFiles.stageInboundBlob(
      fileKey,
      this.apiKeyId,
      this.requestId,
      seq,
      Date.now() + SPILLED_FILE_STAGE_GRACE_MS,
    );
    this.stagedKeys.push(fileKey);
    return fileKey;
  }

  hasStagedKeys(): boolean {
    return this.stagedKeys.length > 0;
  }

  async discard(): Promise<void> {
    if (this.stagedKeys.length === 0) return;
    const token = crypto.randomUUID();
    const claimed = await this.repo.spilledFiles.claimStagedInboundBlobs(
      token,
      this.stagedKeys,
      Date.now(),
    );
    if (claimed.length === 0) return;
    await this.fileStore.deleteKeys(claimed);
    await this.repo.spilledFiles.acknowledge(token);
  }
}

type OffloadReadState = {
  readonly kind: 'offload';
  readonly session: InboundJsonOffloadSession;
  readonly parser: JsonSpillStreamParser;
};

type NonMultipartReadState =
  | { readonly kind: 'pending'; chunks: Array<Uint8Array | undefined> }
  | { readonly kind: 'inline'; readonly decoder: TextBodyDecoder }
  | OffloadReadState
  | { readonly kind: 'invalid-json' };

const isOffloadingEnabled = async (repo: Repo): Promise<boolean> => {
  const settings = await repo.siteSettings.get();
  return resolveOffloadLargeRequestFields(settings.offloadLargeRequestFields, getRuntimeKind());
};

const cleanupOffloadState = async (state: NonMultipartReadState, reason?: unknown): Promise<void> => {
  if (state.kind !== 'offload') return;
  await state.parser.abort(reason);
  await state.session.discard().catch(error => {
    console.error('[inbound-offload] staged discard failed:', error);
  });
};

const drainChunksIntoTextDecoder = (chunks: Array<Uint8Array | undefined>): TextBodyDecoder => {
  const decoder = createTextBodyDecoder();
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    chunks[i] = undefined;
    if (chunk !== undefined) decoder.push(chunk);
  }
  chunks.length = 0;
  return decoder;
};

const feedOffloadChunk = async (
  offloadState: OffloadReadState,
  chunk: Uint8Array,
): Promise<OffloadReadState | { readonly kind: 'invalid-json' }> => {
  try {
    await offloadState.parser.feed(chunk);
    return offloadState;
  } catch (err) {
    if (err instanceof JsonStreamParseError) {
      await cleanupOffloadState(offloadState, err);
      return { kind: 'invalid-json' };
    }
    throw err;
  }
};

// Reads a non-multipart body in one pass alongside streaming dump capture.
// Until `INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES` is declared or received,
// raw chunks stay in `pending` so smaller bodies skip the `site_settings`
// lookup and decode/parse via `parseJSONWithRawNumbers` after dump upload
// completes, while larger chunked bodies can replay those chunks into
// `createJsonSpillStreamParser` once they cross the threshold.
const readAndParseNonMultipartHttpBody = async (
  rawBody: ReadableStream<Uint8Array>,
  declaredLength: number | null,
  signal: AbortSignal,
  contentType: string,
  dump: DumpAccumulator | null,
  auth: GatewayAuth,
  repo: Repo,
  fileStore: FileStore,
): Promise<{
  readonly body: HttpRequestBody;
  readonly offload: InboundJsonOffloadSession | null;
}> => {
  const createOffloadState = (): OffloadReadState => {
    const session = new InboundJsonOffloadSession(auth.apiKey.id, repo, fileStore);
    const parser = createJsonSpillStreamParser({
      fileStore,
      allocateFileKey: encoding => session.allocateFileKey(encoding),
      createTextHasher: () => responsesContentHasherFor(auth).createBlobTextHasher(),
      thresholdBytes: INBOUND_JSON_OFFLOAD_LEAF_THRESHOLD_BYTES,
      maxBlobs: INBOUND_JSON_OFFLOAD_MAX_BLOBS,
      nonSpilledKeys: INBOUND_JSON_NON_SPILLED_KEYS,
      signal,
    });
    return { kind: 'offload', session, parser };
  };

  let state: NonMultipartReadState = { kind: 'pending', chunks: [] };
  let bodyByteLength = 0;

  if (declaredLength !== null && declaredLength >= INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES) {
    state = (await isOffloadingEnabled(repo))
      ? createOffloadState()
      : { kind: 'inline', decoder: createTextBodyDecoder() };
  }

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
          const chunks: Array<Uint8Array | undefined> = state.chunks;
          state.chunks = [];
          if (await isOffloadingEnabled(repo)) {
            let offloadState: OffloadReadState | { readonly kind: 'invalid-json' } = createOffloadState();
            state = offloadState;
            for (let i = 0; i < chunks.length; i += 1) {
              const chunk = chunks[i];
              chunks[i] = undefined;
              if (chunk === undefined) continue;
              offloadState = await feedOffloadChunk(offloadState, chunk);
              state = offloadState;
              if (offloadState.kind === 'invalid-json') break;
            }
          } else {
            state = { kind: 'inline', decoder: drainChunksIntoTextDecoder(chunks) };
          }
        }
      } else if (state.kind === 'inline') {
        state.decoder.push(value);
      } else if (state.kind === 'offload') {
        state = await feedOffloadChunk(state, value);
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
    const { text, validUtf8 } = drainChunksIntoTextDecoder(state.chunks).finish();
    return { body: parseDecodedTextBody(text, validUtf8), offload: null };
  }

  if (state.kind === 'inline') {
    const { text, validUtf8 } = state.decoder.finish();
    return { body: parseDecodedTextBody(text, validUtf8), offload: null };
  }

  if (state.kind === 'invalid-json') {
    return { body: { kind: 'text', text: '' }, offload: null };
  }

  try {
    const parsed = await state.parser.finish();
    return {
      body: { kind: 'json', value: parsed },
      offload: state.session.hasStagedKeys() ? state.session : null,
    };
  } catch (err) {
    await cleanupOffloadState(state, err);
    if (err instanceof JsonStreamParseError) {
      return { body: { kind: 'text', text: '' }, offload: null };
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
): Promise<{
  readonly body: HttpRequestBody;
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

  return parseDecodedTextBody(text, true);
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
  offload: InboundJsonOffloadSession | null,
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
  runDump: (() => Promise<void>) | null,
): void => {
  if (runDump === null && offload === null) return;
  const tracked = (async () => {
    // Drain pending host background work (detached workers, async stream
    // disposal, and cancelled calls) before finalizing dump archives and
    // claiming unadopted offload keys.
    await drainHost();
    let dumpError: unknown = null;
    if (runDump !== null) {
      try {
        await runDump();
      } catch (error) {
        dumpError = error;
      }
    }
    if (offload !== null) {
      try {
        await offload.discard();
      } catch (error) {
        console.error('[inbound-offload] staged discard failed:', error);
      }
    }
    if (dumpError !== null) {
      throw dumpError;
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
  const runDump = dump === null
    ? null
    : async () => {
      try {
        await dump.writeCaptured(buildSnapshot());
      } catch (error) {
        console.error('[dump] archive write failed:', error);
        throw error;
      }
    };
  schedulePostRequestWork(offload, drainHost, waitUntil, runDump);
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
  schedulePostRequestWork(offload, drainHost, waitUntil, runDump);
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
        null,
        startedAt,
        {
          repo: bindings.repo,
          dumpStore: bindings.dumpStore,
          dumpBroker: bindings.dumpBroker,
        },
      );

  let offload: InboundJsonOffloadSession | null = null;
  try {
    const read = await readAndParseInboundHttpBody(c, dump, auth, bindings);
    offload = read.offload;

    const services = createGatewayServices({
      auth,
      startedAt,
      runtimeLocation,
      bindings,
      dump,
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
    await offload?.discard().catch(discardErr => {
      console.error('[inbound-offload] staged discard failed:', discardErr);
    });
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
  const host = createHostScope({
    signal: inboundSignal,
    waitUntil,
  });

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
    ));
    res = await call;
  } catch (error) {
    if (call !== null) host.cancel(call);
    host.close();

    // Client disconnect before response headers: terminate cleanly without
    // synthesizing a panic response or archiving a panic dump.
    if (inboundSignal.aborted) {
      submitPostRequestDiscard(dump, offload, () => host.drainBackground(), waitUntil);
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
    const capturedBytes = allowedBytes ?? new Uint8Array(0);
    submitPostRequestWrite(dump, () => ({
      status: panicHead.status,
      headers: panicHeaders,
      rawCaptured: true,
      streamed: false,
      bytes: capturedBytes,
      payloadBytes: capturedBytes.byteLength,
      streamError: null,
    }), offload, () => host.drainBackground(), waitUntil);

    return new Response(allowedBytes, {
      status: panicHead.status,
      headers: new Headers(panicHeaders),
    });
  }

  if (inboundSignal.aborted) {
    // Cancelling the call aborts its child signal and discards any transferred
    // resources (including an unopened SSE stream) in abort-first order.
    host.cancel(call);
    host.close();
    submitPostRequestDiscard(dump, offload, () => host.drainBackground(), waitUntil);
    return new Response(null, { status: 499 });
  }

  const { head, body } = res['inbound.http.response'];
  const { status, headers } = head;
  const wireLines = headersToPlainEntries(headers);
  const responseHeaders = new Headers(wireLines);

  if (body.kind !== 'sse') {
    host.cancel(call);
    host.close();

    const allowedBytes = allowsBody(status) ? serializeBufferedHttpResponseBody(body) : null;
    const capturedBytes = allowedBytes ?? new Uint8Array(0);
    submitPostRequestWrite(dump, () => ({
      status,
      headers: wireLines,
      rawCaptured: true,
      streamed: false,
      bytes: capturedBytes,
      payloadBytes: capturedBytes.byteLength,
      streamError: null,
    }), offload, () => host.drainBackground(), waitUntil);
    return new Response(allowedBytes, { status, headers: responseHeaders });
  }

  if (!allowsBody(status)) {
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

  const teardown = (): void => {
    if (tornDown) return;
    tornDown = true;
    // Cancel the call before discarding the reader so every upstream producer
    // observes `signal.aborted === true` before drain-to-EOF runs.
    host.cancel(call);
    reader.discard();
    host.close();
    const bytes = dump === null ? new Uint8Array(0) : concatChunks(capturedChunks, totalBytes);
    capturedChunks.length = 0;
    submitPostRequestWrite(dump, () => ({
      status,
      headers: wireLines,
      rawCaptured: true,
      streamed: true,
      bytes,
      encoding: 'utf8',
      payloadBytes: totalBytes,
      streamError,
    }), offload, () => host.drainBackground(), waitUntil);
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
