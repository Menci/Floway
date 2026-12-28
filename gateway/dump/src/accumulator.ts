// Per-request dump archive collector instantiated by HTTP and WebSocket hosts
// when the API key has dump retention configured, exposing mid-flight hooks
// for pipeline stages to record outcomes, frames, and upstream exchanges.

import type { DumpBroker } from './broker.ts';
import { createHttpCapture } from './http-capture.ts';
import { getDumpBroker, getDumpStore } from './registry.ts';
import type { DumpBodyWriter, DumpSpillSession, DumpStore } from './store-contract.ts';
import { ulid } from './ulid.ts';
import { contentTypeOf } from './wire.ts';
import {
  outputTokenQuantity,
  sumInputTokenQuantities,
  type DumpBlobBody,
  type DumpBody,
  type DumpErrorMeta,
  type DumpMetadata,
  type DumpRecordId,
  type DumpRequestBody,
  type DumpStreamEvent,
  type DumpTargetApi,
  type DumpUpstreamRef,
  type DumpWriteExchange,
  type DumpWriteRecord,
  type MeteredModelIdentity,
  type StoredDumpResponseBody,
  type StoredDumpUpstreamResponse,
  type UsageQuantities,
} from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import { type ProtocolFrame } from '@floway-dev/protocols/common';
import type { HttpCapture } from '@floway-dev/upstream';

const EMPTY_BYTES = new Uint8Array(0);

export interface DumpUpstreamLookup {
  readonly upstreams: {
    getById(id: string): Promise<DumpUpstreamRef | null>;
  };
}

// Captured once at the host boundary so persistence never re-reads the
// consumed inbound request stream.
interface DumpRequestSnapshot {
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly bodyByteLength?: number;
  readonly streamError?: string | null;
}

// Handle returned by `DumpAccumulator.beginRequestBody` so HTTP hosts stream
// inbound chunks into dump storage without touching spill sessions or error
// isolation directly.
export interface DumpInboundRequestHandle {
  write(chunk: Uint8Array): Promise<void>;
  finish(byteLength: number): Promise<void>;
  fail(error: unknown, streamError: string): Promise<void>;
}

interface DumpResponseCaptureInput {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly rawCaptured: boolean;
  readonly streamed?: boolean;
  readonly bytes: Uint8Array;
  readonly encoding?: DumpBody['encoding'];
  readonly payloadBytes: number;
  readonly streamError: string | null;
}

interface DumpAccumulatorBindings {
  readonly repo?: DumpUpstreamLookup;
  readonly dumpStore?: DumpStore;
  readonly dumpBroker?: DumpBroker;
}

const oneLineError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

const resolveUpstreamRef = async (repo: DumpUpstreamLookup, id: string | null): Promise<DumpUpstreamRef | null> => {
  if (!id) return null;
  const upstream = await repo.upstreams.getById(id);
  if (!upstream) return null;
  return { id: upstream.id, name: upstream.name, kind: upstream.kind, hue: upstream.hue };
};

const isBlobEmpty = (body: DumpBlobBody): boolean =>
  body.kind === 'bytes' ? body.bytes.byteLength === 0 : body.byteLength === 0;

const settleHandled = <T>(promise: Promise<T>): Promise<T> => {
  void promise.catch(() => {});
  return promise;
};

// Per-request dump archive collector. Translation target metadata and upstream
// API error envelopes are stamped solely after failover selects a winning
// candidate, and `ttftMs` is retained solely when the host archives a streamed
// response (`streamed: true`).
export class DumpAccumulator {
  readonly recordId: DumpRecordId;
  readonly exchanges: DumpWriteExchange[] = [];
  private readonly session: DumpSpillSession;
  private readonly httpCaptureSession: ReturnType<typeof createHttpCapture>;
  readonly httpCapture: HttpCapture;
  private readonly events: DumpStreamEvent[] = [];
  private _sentPayloadBytes = 0;
  private requestByteLength: number;
  private requestStreamError: string | null;
  private model: string | null = null;
  private upstreamId: string | null = null;
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private ttftMs: number | null = null;
  private errorMeta: DumpErrorMeta | null = null;
  private attemptUpstreamErrorId: string | null = null;
  private capturedRequestBody: Promise<DumpRequestBody>;
  // Pre-translation (target-protocol) view. Populated only on translated turns;
  // stays empty on native turns.
  private readonly upstreamEvents: DumpStreamEvent[] = [];
  private upstreamTargetApi: DumpTargetApi | null = null;
  private upstreamApiErrorEnvelope: { status: number; headers: Array<[string, string]>; body: Uint8Array | null } | null = null;

  constructor(
    private readonly apiKey: { readonly id: string },
    private readonly requestSnapshot: DumpRequestSnapshot,
    requestBody: Uint8Array | null,
    private readonly startedAt: number,
    private readonly bindings: DumpAccumulatorBindings = {},
  ) {
    this.recordId = ulid(startedAt);
    this.requestByteLength = requestSnapshot.bodyByteLength ?? (requestBody?.byteLength ?? 0);
    this.requestStreamError = requestSnapshot.streamError ?? null;
    this.session = this.store().createSession(apiKey.id, this.recordId, startedAt);
    // When the caller hands over an eager buffer (e.g. WebSocket turns), start
    // capture immediately; streaming HTTP hosts pass `null` and drive
    // `beginRequestBody()` or `captureRequestBytes()`.
    this.capturedRequestBody = requestBody === null
      ? Promise.resolve({ kind: 'bytes', bytes: EMPTY_BYTES })
      : settleHandled(this.session.captureRequestBytes(requestBody, contentTypeOf(requestSnapshot.headers)));
    this.httpCaptureSession = createHttpCapture(this.exchanges, this.session);
    this.httpCapture = this.httpCaptureSession.capture;
  }

  // Streams inbound request chunks into dump storage, isolating any dump-sink
  // failure onto `capturedRequestBody` so the main request path is unaffected.
  beginRequestBody(contentType: string): DumpInboundRequestHandle {
    let writer: DumpBodyWriter<DumpRequestBody> | null = this.session.createRequestWriter(contentType);
    let writerFailure: { readonly value: unknown } | null = null;

    return {
      write: async (chunk: Uint8Array): Promise<void> => {
        if (writer === null || chunk.byteLength === 0) return;
        try {
          await writer.write(chunk);
        } catch (error) {
          writerFailure = { value: error };
          const failedWriter = writer;
          writer = null;
          await failedWriter.abort(error).catch(() => {});
        }
      },
      finish: async (byteLength: number): Promise<void> => {
        this.requestByteLength = byteLength;
        if (writerFailure !== null) {
          this.capturedRequestBody = settleHandled(Promise.reject(writerFailure.value));
          return;
        }
        if (writer === null) return;
        const active = writer;
        writer = null;
        try {
          this.capturedRequestBody = Promise.resolve(await active.finish());
        } catch (error) {
          this.capturedRequestBody = settleHandled(Promise.reject(error));
        }
      },
      fail: async (error: unknown, streamError: string): Promise<void> => {
        this.requestByteLength = 0;
        this.requestStreamError = streamError;
        if (writer !== null) {
          const active = writer;
          writer = null;
          await active.abort(error).catch(() => {});
        }
        await this.session.discard().catch(() => {});
        this.capturedRequestBody = Promise.resolve({ kind: 'bytes', bytes: EMPTY_BYTES });
      },
    };
  }

  // Captures a buffered inbound request (such as multipart), awaiting spill
  // completion before the caller parses it while isolating dump-sink failures.
  async captureRequestBytes(bytes: Uint8Array, contentType: string, streamError: string | null): Promise<void> {
    this.requestByteLength = bytes.byteLength;
    this.requestStreamError = streamError;
    const capture = settleHandled(this.session.captureRequestBytes(bytes, contentType));
    this.capturedRequestBody = capture;
    await capture.catch(() => {});
  }

  // Retires and deletes any staged files belonging to this request when it
  // terminates without calling `writeCaptured` (e.g. client abort before
  // response headers).
  async discard(): Promise<void> {
    await this.httpCaptureSession.finalize().catch(() => {});
    await this.capturedRequestBody.catch(() => {});
    await this.session.discard();
  }

  private repo(): DumpUpstreamLookup {
    return this.bindings.repo ?? getRepo();
  }

  private store(): DumpStore {
    return this.bindings.dumpStore ?? getDumpStore();
  }

  private broker(): DumpBroker {
    return this.bindings.dumpBroker ?? getDumpBroker();
  }

  // --- mid-flight hooks ---

  requestedModel(model: string): void {
    this.model = model;
  }

  setUpstream(upstreamId: string): void {
    this.upstreamId = upstreamId;
  }

  setTtftMs(ms: number | null): void {
    if (ms !== null && this.ttftMs === null) {
      this.ttftMs = ms;
    }
  }

  beginFailoverAttempt(): void {
    this.attemptUpstreamErrorId = null;
  }

  markUpstreamAttemptError(upstreamId: string): void {
    this.attemptUpstreamErrorId = upstreamId;
  }

  consumeFailoverAttemptUpstreamError(): string | null {
    const upstreamId = this.attemptUpstreamErrorId;
    this.attemptUpstreamErrorId = null;
    return upstreamId;
  }

  error(kind: 'upstream' | 'gateway', upstream?: string): void {
    this.errorMeta = { kind };
    if (upstream !== undefined) this.upstreamId = upstream;
  }

  failed(reason: unknown): void {
    this.errorMeta = { kind: 'failed', reason: typeof reason === 'string' ? reason : oneLineError(reason) };
  }

  // Records one protocol frame. Stored as the canonical ProtocolFrame so
  // neither serialization nor parsing happens on this path; the dashboard
  // derives the SSE wire view on demand via the per-protocol
  // frame-to-SSE encoder + reducer.
  frame(frame: ProtocolFrame<unknown>): void {
    this.events.push({ frame, ts: Date.now() - this.startedAt });
  }

  // --- pre-translation upstream hooks ---

  // Stamped when a translated attempt wins failover so `meta.targetApi` is set
  // even when the upstream stream produces zero frames (e.g. immediate done).
  setUpstreamTargetApi(api: DumpTargetApi): void {
    this.upstreamTargetApi = api;
  }

  // Records one ORIGINAL target-protocol frame, before Floway translates it
  // into the source protocol. Same shape as `frame()` so the dashboard renders
  // the upstream view with the same collected+events experience, dispatched
  // by `meta.targetApi` instead of `meta.path`.
  upstreamFrame(frame: ProtocolFrame<unknown>): void {
    this.upstreamEvents.push({ frame, ts: Date.now() - this.startedAt });
  }

  // Captures the verbatim upstream api-error envelope (status/headers/body)
  // BEFORE the optional `trip.error` rewrite.
  upstreamApiError(error: { status: number; headers: ReadonlyArray<readonly [string, string]>; body: Uint8Array | null }): void {
    this.upstreamApiErrorEnvelope = {
      status: error.status,
      headers: error.headers.map(([name, value]) => [name, value]),
      body: error.body,
    };
  }

  get sentPayloadBytes(): number {
    return this._sentPayloadBytes;
  }

  recordSentPayloadBytes(byteLength: number): void {
    this._sentPayloadBytes += byteLength;
  }

  success(identity: MeteredModelIdentity, quantities: UsageQuantities | null): void {
    this.model = identity.model;
    this.upstreamId = identity.upstream;
    if (quantities === null) return;
    const input = sumInputTokenQuantities(quantities);
    if (input !== null) {
      this.inputTokens = (this.inputTokens ?? 0) + input;
    }
    const output = outputTokenQuantity(quantities);
    if (output !== null) {
      this.outputTokens = (this.outputTokens ?? 0) + output;
    }
  }

  // --- response-side: host persistence ---

  // Persists a response whose bytes were already captured inside the host's
  // single ReadableStream or WebSocket turn (no `response.body.tee()`).
  async writeCaptured(response: DumpResponseCaptureInput): Promise<void> {
    await this.httpCaptureSession.finalize();

    try {
      const completedAt = Date.now();
      const responseBody: StoredDumpResponseBody = this.events.length > 0
        ? { type: 'stream', events: this.events }
        : response.bytes.byteLength > 0 || response.streamError !== null
          ? { type: 'bytes', body: response.bytes }
          : { type: 'none' };

      const ttftMs = response.streamed === true ? this.ttftMs : null;

      const resolvedUpstreamId = this.upstreamId ?? this.exchanges.at(-1)?.upstreamId ?? null;
      const meta: DumpMetadata = {
        id: this.recordId,
        startedAt: this.startedAt,
        completedAt,
        method: this.requestSnapshot.method,
        path: this.requestSnapshot.path,
        status: response.status,
        upstream: resolvedUpstreamId === null ? null : await resolveUpstreamRef(this.repo(), resolvedUpstreamId),
        model: this.model,
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        requestBytes: this.requestByteLength,
        responseBytes: response.payloadBytes,
        durationMs: completedAt - this.startedAt,
        ttftMs,
        // Precedence: an explicit error stamp from pipeline execution wins;
        // otherwise a request-body read failure (operator-side payload didn't
        // arrive intact) outranks a response-body read failure. Both stream-
        // read failures surface as `kind: 'failed'`.
        error: this.errorMeta
          ?? (this.requestStreamError !== null ? { kind: 'failed', reason: this.requestStreamError } : null)
          ?? (response.streamError !== null ? { kind: 'failed', reason: response.streamError } : null),
        targetApi: this.upstreamTargetApi,
      };

      const upstream = this.buildTranslatedUpstreamView();

      // Commit the row before publishing so subscribers fetching detail off the meta frame find it.
      const record: DumpWriteRecord = {
        capture: {
          exchanges: this.exchanges,
          ...(response.rawCaptured ? {
            response: {
              body: {
                kind: 'bytes',
                bytes: response.bytes,
                ...(response.encoding === undefined ? {} : { encoding: response.encoding }),
              },
              complete: response.streamError === null,
              error: response.streamError,
            },
          } : {}),
        },
        meta,
        request: {
          method: this.requestSnapshot.method,
          path: this.requestSnapshot.path,
          headers: this.requestSnapshot.headers.map(([k, v]) => [k, v]),
          body: await this.capturedRequestBody,
        },
        response: {
          status: response.status,
          headers: response.headers.map(([k, v]) => [k, v]),
          body: responseBody,
          ...(upstream !== undefined ? { upstream } : {}),
        },
      };
      await this.store().put(this.apiKey.id, record);
      await this.broker().publish(this.apiKey.id, meta);
    } finally {
      // Any files adopted into `owned` by `put()` are unaffected; unreferenced
      // staged files (e.g. an aborted mid-upload exchange or a failed `put()`)
      // are retired and deleted immediately.
      await this.session.discard().catch(() => {});
    }
  }

  // --- private: persist ---

  private buildTranslatedUpstreamView(): StoredDumpUpstreamResponse | undefined {
    // Native turns omit `record.response.upstream` and keep `meta.targetApi` null.
    if (this.upstreamTargetApi === null) return undefined;

    if (this.upstreamApiErrorEnvelope !== null) {
      return {
        status: this.upstreamApiErrorEnvelope.status,
        headers: this.upstreamApiErrorEnvelope.headers,
        body: this.upstreamApiErrorEnvelope.body === null
          ? { type: 'none' }
          : { type: 'bytes', body: { kind: 'bytes', bytes: this.upstreamApiErrorEnvelope.body } },
      };
    }

    const winningResponse = (
      this.upstreamId === null
        ? this.exchanges.at(-1)
        : this.exchanges.findLast(exchange => exchange.upstreamId === this.upstreamId)
          ?? this.exchanges.at(-1)
    )?.response ?? null;

    if (this.upstreamEvents.length > 0) {
      return {
        status: winningResponse?.status ?? null,
        headers: winningResponse?.headers ?? [],
        body: { type: 'stream', events: this.upstreamEvents },
      };
    }

    if (winningResponse !== null) {
      return {
        status: winningResponse.status,
        headers: winningResponse.headers,
        body: isBlobEmpty(winningResponse.body)
          ? { type: 'none' }
          : { type: 'bytes', body: winningResponse.body },
      };
    }

    return undefined;
  }
}
