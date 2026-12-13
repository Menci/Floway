// Per-request dump archive collector instantiated by HTTP and WebSocket hosts
// when the API key has dump retention configured, exposing mid-flight hooks
// for pipeline stages to record outcomes, frames, and upstream exchanges.

import type { DumpBroker } from './broker.ts';
import { createHttpCapture } from './http-capture.ts';
import { getDumpBroker, getDumpStore } from './registry.ts';
import type { DumpStore } from './store-contract.ts';
import { ulid } from './ulid.ts';
import { encodeBodyForWire } from './wire.ts';
import {
  outputTokenQuantity,
  sumInputTokenQuantities,
  type DumpBody,
  type DumpCapture,
  type DumpErrorMeta,
  type DumpMetadata,
  type DumpStreamEvent,
  type DumpTargetApi,
  type DumpUpstreamRef,
  type DumpWriteRecord,
  type PreparedDumpRequestBody,
  type StoredDumpResponseBody,
  type StoredDumpUpstreamResponse,
  type TelemetryModelIdentity,
  type UsageQuantities,
} from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import { decodeForgivingBase64, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { HttpCapture } from '@floway-dev/upstream';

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
  readonly bodyByteLength: number;
  readonly streamError: string | null;
}

interface DumpResponseCaptureInput {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly rawCaptured: boolean;
  readonly streamed?: boolean;
  readonly bytes: Uint8Array;
  readonly payloadBytes: number;
  readonly streamError: string | null;
}

interface DumpAccumulatorBindings {
  readonly repo?: DumpUpstreamLookup;
  readonly dumpStore?: DumpStore;
  readonly dumpBroker?: DumpBroker;
}

const textEncoder = new TextEncoder();

const oneLineError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

const decodeWireBodyBytes = (body: DumpBody): Uint8Array =>
  body.encoding === 'utf8' ? textEncoder.encode(body.data) : decodeForgivingBase64(body.data);

const resolveUpstreamRef = async (repo: DumpUpstreamLookup, id: string | null): Promise<DumpUpstreamRef | null> => {
  if (!id) return null;
  const upstream = await repo.upstreams.getById(id);
  if (!upstream) return null;
  return { id: upstream.id, name: upstream.name, kind: upstream.kind, hue: upstream.hue };
};

// Per-request dump archive collector. Translation target metadata and upstream
// API error envelopes are stamped solely after failover selects a winning
// candidate, and `ttftMs` is retained solely when the host archives a streamed
// response (`streamed: true`).
export class DumpAccumulator {
  readonly exchanges: DumpCapture['exchanges'] = [];
  private readonly httpCaptureSession = createHttpCapture(this.exchanges);
  readonly httpCapture: HttpCapture = this.httpCaptureSession.capture;
  private readonly events: DumpStreamEvent[] = [];
  private _sentPayloadBytes = 0;
  private model: string | null = null;
  private upstreamId: string | null = null;
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private ttftMs: number | null = null;
  private errorMeta: DumpErrorMeta | null = null;
  private attemptUpstreamErrorId: string | null = null;
  private readonly preparedRequestBody: Promise<PreparedDumpRequestBody>;
  // Pre-translation (target-protocol) view. Populated only on translated turns;
  // stays empty on native turns.
  private readonly upstreamEvents: DumpStreamEvent[] = [];
  private upstreamTargetApi: DumpTargetApi | null = null;
  private upstreamApiErrorEnvelope: { status: number; headers: Array<[string, string]>; body: Uint8Array | null } | null = null;

  constructor(
    private readonly apiKey: { readonly id: string },
    private readonly requestSnapshot: DumpRequestSnapshot,
    requestBody: Uint8Array | ReadableStream<Uint8Array> | Promise<PreparedDumpRequestBody>,
    private readonly startedAt: number,
    private readonly bindings: DumpAccumulatorBindings = {},
  ) {
    this.preparedRequestBody = requestBody instanceof Uint8Array || requestBody instanceof ReadableStream
      ? this.store().prepareRequestBody(requestBody)
      : requestBody;
    // Preparation starts eagerly and is awaited at terminal persistence. Mark
    // a rejection handled immediately so a long upstream wait cannot surface
    // it as an unhandled promise before `writeCaptured()` records the dump failure.
    void this.preparedRequestBody.catch(() => {});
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

  success(identity: TelemetryModelIdentity, quantities: UsageQuantities | null): void {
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

    // ULID-from-completedAt keeps ids increasing with row creation time; the
    // random tail provides the deterministic tie-breaker for one millisecond.
    const completedAt = Date.now();
    const recordId = ulid(completedAt);

    // Prefer the accumulator's frame log so dumps reflect the gateway's
    // frame sequence regardless of negotiated wire shape; passthrough
    // endpoints with no frames fall back to captured bytes.
    const responseBody: StoredDumpResponseBody = this.events.length > 0
      ? { type: 'stream', events: this.events }
      : response.bytes.byteLength > 0 || response.streamError !== null
        ? { type: 'bytes', body: response.bytes }
        : { type: 'none' };

    const ttftMs = response.streamed === true ? this.ttftMs : null;

    const resolvedUpstreamId = this.upstreamId ?? this.exchanges.at(-1)?.upstreamId ?? null;
    const meta: DumpMetadata = {
      id: recordId,
      startedAt: this.startedAt,
      completedAt,
      method: this.requestSnapshot.method,
      path: this.requestSnapshot.path,
      status: response.status,
      upstream: resolvedUpstreamId === null ? null : await resolveUpstreamRef(this.repo(), resolvedUpstreamId),
      model: this.model,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      requestBytes: this.requestSnapshot.bodyByteLength,
      responseBytes: response.payloadBytes,
      durationMs: completedAt - this.startedAt,
      ttftMs,
      // Precedence: an explicit error stamp from pipeline execution wins;
      // otherwise a request-body read failure (operator-side payload didn't
      // arrive intact) outranks a response-body read failure. Both stream-
      // read failures surface as `kind: 'failed'`.
      error: this.errorMeta
        ?? (this.requestSnapshot.streamError !== null ? { kind: 'failed', reason: this.requestSnapshot.streamError } : null)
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
            body: encodeBodyForWire(response.bytes, response.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? ''),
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
        body: await this.preparedRequestBody,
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
          : { type: 'bytes', body: this.upstreamApiErrorEnvelope.body },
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
      const bytes = decodeWireBodyBytes(winningResponse.body);
      return {
        status: winningResponse.status,
        headers: winningResponse.headers,
        body: bytes.byteLength > 0 ? { type: 'bytes', body: bytes } : { type: 'none' },
      };
    }

    return undefined;
  }
}
