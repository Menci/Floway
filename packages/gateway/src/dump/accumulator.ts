// Per-request dump pipeline. Opens the dump session (request snapshot +
// opt-in decision) and exposes the mid-flight hooks the respond layer
// calls to record outcomes and frames. When the api key has no retention
// configured, opening returns null and the data plane pays no per-request
// cost.

import type { DumpBroker } from './broker.ts';
import { createHttpCapture } from './http-capture.ts';
import { getDumpBroker, getDumpStore } from './registry.ts';
import type { DumpStore } from './store-contract.ts';
import type {
  DumpBody,
  DumpCapture,
  DumpErrorMeta,
  DumpMetadata,
  DumpStreamEvent,
  DumpTargetApi,
  DumpUpstreamRef,
  DumpWriteRecord,
  PreparedDumpRequestBody,
  StoredDumpResponseBody,
  StoredDumpUpstreamResponse,
} from './types.ts';
import { encodeBodyForWire } from './wire.ts';
import { attemptTtftMs, type AttemptTiming } from '../data-plane/shared/attempt-timing.ts';
import type { TelemetryModelIdentity } from '../data-plane/shared/telemetry/types.ts';
import { getRepo } from '../repo/index.ts';
import type { ApiKey, Repo, TokenUsage } from '../repo/types.ts';
import { ulid } from '../shared/ulid.ts';
import type { BackgroundScheduler } from '@floway-dev/platform';
import { decodeForgivingBase64, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { HttpCapture } from '@floway-dev/upstream';

// Frozen at ctx construction so `finalize` never has to re-read a stream
// the handler already consumed.
export interface DumpRequestSnapshot {
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly bodyByteLength: number;
  readonly streamError: string | null;
}

export interface DumpResponseCaptureInput {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly rawCaptured: boolean;
  readonly bytes: Uint8Array;
  readonly payloadBytes: number;
  readonly streamError: string | null;
}

export interface DumpAccumulatorBindings {
  readonly repo?: Repo;
  readonly dumpStore?: DumpStore;
  readonly dumpBroker?: DumpBroker;
}

export interface DumpTranslationSnapshot {
  readonly upstreamTargetApi: DumpTargetApi | null;
  readonly upstreamEvents: readonly DumpStreamEvent[];
  readonly upstreamApiErrorEnvelope: {
    readonly status: number;
    readonly headers: Array<[string, string]>;
    readonly body: Uint8Array | null;
  } | null;
}

const textEncoder = new TextEncoder();

// Anthropic-style disjoint per-category counts: input excludes cache reads
// and cache writes; sum the present ones onto the dump's single inputTokens
// column. Missing categories stay null (not measured) instead of zero so a
// recorded zero genuinely means "upstream said zero".
const tokenUsageInput = (usage: TokenUsage | null): number | null => {
  if (!usage) return null;
  const { input, input_cache_read, input_cache_write } = usage;
  if (input === undefined && input_cache_read === undefined && input_cache_write === undefined) return null;
  return (input ?? 0) + (input_cache_read ?? 0) + (input_cache_write ?? 0);
};

const oneLineError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

const headerPairs = (headers: Headers | ReadonlyArray<readonly [string, string]>): Array<[string, string]> => {
  if (Array.isArray(headers)) {
    return headers.map(([name, value]) => [name, value]);
  }
  const pairs: Array<[string, string]> = [];
  (headers as Headers).forEach((value, name) => { pairs.push([name, value]); });
  return pairs;
};

const decodeWireBodyBytes = (body: DumpBody): Uint8Array =>
  body.encoding === 'utf8' ? textEncoder.encode(body.data) : decodeForgivingBase64(body.data);

const resolveUpstreamRef = async (repo: Repo, id: string | null): Promise<DumpUpstreamRef | null> => {
  if (!id) return null;
  const upstream = await repo.upstreams.getById(id);
  if (!upstream) return null;
  return { id: upstream.id, name: upstream.name, kind: upstream.kind, hue: upstream.hue };
};

export class DumpAccumulator {
  readonly exchanges: DumpCapture['exchanges'] = [];
  readonly httpCapture: HttpCapture = createHttpCapture(this.exchanges);
  private readonly events: DumpStreamEvent[] = [];
  private sentPayloadBytes = 0;
  private model: string | null = null;
  private upstreamId: string | null = null;
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private explicitTtftMs: number | null | undefined = undefined;
  private errorMeta: DumpErrorMeta | null = null;
  private readonly preparedRequestBody: Promise<PreparedDumpRequestBody>;
  private readonly pendingMetadata: Promise<unknown>[] = [];
  // Pre-translation (target-protocol) view. Populated only on translated turns;
  // stays empty on native turns.
  private readonly upstreamEvents: DumpStreamEvent[] = [];
  private upstreamTargetApi: DumpTargetApi | null = null;
  private upstreamApiErrorEnvelope: { status: number; headers: Array<[string, string]>; body: Uint8Array | null } | null = null;

  constructor(
    private readonly apiKey: ApiKey,
    private readonly requestSnapshot: DumpRequestSnapshot,
    requestBody: Uint8Array,
    private readonly startedAt: number,
    private readonly backgroundScheduler: BackgroundScheduler,
    private wantsStream: boolean = false,
    private readonly timing?: AttemptTiming,
    private readonly bindings: DumpAccumulatorBindings = {},
  ) {
    this.preparedRequestBody = this.store().prepareRequestBody(requestBody);
    // Preparation starts eagerly and is awaited at terminal persistence. Mark
    // a rejection handled immediately so a long upstream wait cannot surface
    // it as an unhandled promise before `write()` records the dump failure.
    void this.preparedRequestBody.catch(() => {});
  }

  private repo(): Repo {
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

  setWantsStream(wantsStream: boolean): void {
    this.wantsStream = wantsStream;
  }

  setTtftMs(ms: number | null): void {
    this.explicitTtftMs = ms;
  }

  clearUpstreamTranslation(): void {
    this.upstreamTargetApi = null;
    this.upstreamEvents.length = 0;
    this.upstreamApiErrorEnvelope = null;
  }

  snapshotUpstreamTranslation(): DumpTranslationSnapshot {
    return {
      upstreamTargetApi: this.upstreamTargetApi,
      upstreamEvents: [...this.upstreamEvents],
      upstreamApiErrorEnvelope: this.upstreamApiErrorEnvelope,
    };
  }

  restoreUpstreamTranslation(snapshot: DumpTranslationSnapshot): void {
    this.upstreamTargetApi = snapshot.upstreamTargetApi;
    this.upstreamEvents.splice(0, this.upstreamEvents.length, ...snapshot.upstreamEvents);
    this.upstreamApiErrorEnvelope = snapshot.upstreamApiErrorEnvelope;
  }

  trackMetadata(promise: Promise<unknown>): void {
    this.pendingMetadata.push(promise);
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

  // Stamped eagerly when a turn translates so `meta.targetApi` is set even
  // when the upstream stream produces zero frames (e.g. immediate done).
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
  upstreamApiError(error: { status: number; headers: Headers | ReadonlyArray<readonly [string, string]>; body: Uint8Array | null }): void {
    this.upstreamApiErrorEnvelope = { status: error.status, headers: headerPairs(error.headers), body: error.body };
  }

  recordSentPayloadBytes(byteLength: number): void {
    this.sentPayloadBytes += byteLength;
  }

  success(identity: TelemetryModelIdentity, usage: TokenUsage | null): void {
    this.model = identity.model;
    this.upstreamId = identity.upstream;
    this.inputTokens = tokenUsageInput(usage);
    this.outputTokens = usage?.output ?? null;
  }

  // --- response-side: handler exit ---

  // Persists a response whose bytes were already captured inside the host's
  // single ReadableStream (no `response.body.tee()`).
  writeCaptured(snapshot: DumpResponseCaptureInput): Promise<void> {
    return this.write(snapshot);
  }

  finalize(status: number, headers: ReadonlyArray<readonly [string, string]>): void {
    this.backgroundScheduler(this.write({
      status,
      headers: headers.map(([k, v]) => [k, v]),
      rawCaptured: this.requestSnapshot.method !== 'WS',
      bytes: new Uint8Array(),
      payloadBytes: this.sentPayloadBytes,
      streamError: null,
    }));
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

    if (this.upstreamEvents.length > 0) {
      const lastResponse = this.exchanges.at(-1)?.response ?? null;
      return {
        status: lastResponse?.status ?? null,
        headers: lastResponse?.headers ?? [],
        body: { type: 'stream', events: this.upstreamEvents },
      };
    }

    const lastResponse = this.exchanges.at(-1)?.response ?? null;
    if (lastResponse !== null) {
      const bytes = decodeWireBodyBytes(lastResponse.body);
      return {
        status: lastResponse.status,
        headers: lastResponse.headers,
        body: bytes.byteLength > 0 ? { type: 'bytes', body: bytes } : { type: 'none' },
      };
    }

    return undefined;
  }

  private async write(response: DumpResponseCaptureInput): Promise<void> {
    if (this.pendingMetadata.length > 0) {
      await Promise.allSettled(this.pendingMetadata);
    }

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

    const ttftMs = !this.wantsStream
      ? null
      : this.explicitTtftMs !== undefined
        ? this.explicitTtftMs
        : attemptTtftMs(this.timing);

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
      // Precedence: an explicit error stamp from the respond path wins;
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
}
