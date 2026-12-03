// Per-request dump collector. Captures the client request snapshot, upstream
// HTTP exchanges, delivered client response chunks/frames, and terminal
// metadata, then writes the dump archive record when submitted to waitUntil.

import { HttpCapture } from './http-capture.ts';
import { getDumpBroker, getDumpStore } from './registry.ts';
import type {
  DumpBody,
  DumpCapture,
  DumpErrorMeta,
  DumpMetadata,
  DumpStreamEvent,
  DumpUpstreamRef,
  DumpWriteRecord,
  PreparedDumpRequestBody,
  StoredDumpResponseBody,
  StoredDumpUpstreamResponse,
} from './types.ts';
import { encodeBodyForWire } from './wire.ts';
import { getRepo } from '../repo/index.ts';
import type { ApiKey, Repo, TokenUsage } from '../repo/types.ts';
import { ulid } from '../shared/ulid.ts';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import {
  decodeForgivingBase64,
  doneFrame,
  eventFrame,
  isEventStreamMediaType,
  isJsonObject,
  type ProtocolByteStream,
  type ProtocolEventStream,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import { decodeGeminiGenerateContentStream } from '@floway-dev/protocols/gemini-generate-content';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import type { TelemetryModelIdentity } from '@floway-dev/upstream';

export type DumpTargetApi = NonNullable<DumpMetadata['targetApi']>;
export type DumpApiKeyMeta = Pick<ApiKey, 'id' | 'dumpRetentionSeconds'>;

export interface DumpRequestSnapshot {
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly bodyByteLength: number;
  readonly streamError: string | null;
}

export interface DumpWriteResponseInput {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly rawCaptured?: boolean;
  readonly streamError?: string | null;
}

const textEncoder = new TextEncoder();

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

const decodeDumpBodyBytes = (body: DumpBody): Uint8Array =>
  body.encoding === 'utf8' ? textEncoder.encode(body.data) : decodeForgivingBase64(body.data);

const singleChunkStream = (bytes: Uint8Array): ProtocolByteStream<never> => (async function* () {
  if (bytes.byteLength > 0) {
    yield { ok: true, value: bytes };
  }
})();

const decodeTargetStream = (
  targetApi: DumpTargetApi,
  bytes: Uint8Array,
): ProtocolEventStream<unknown, never> => {
  const stream = singleChunkStream(bytes);
  switch (targetApi) {
  case 'anthropicMessages': return decodeAnthropicMessagesStream(stream);
  case 'geminiGenerateContent': return decodeGeminiGenerateContentStream(stream);
  case 'openaiChatCompletions': return decodeOpenAIChatCompletionsStream(stream);
  case 'openaiResponses': return decodeOpenAIResponsesStream(stream);
  }
};

const deriveUpstreamResponseFromExchange = async (
  exchange: DumpCapture['exchanges'][number] | undefined,
  targetApi: DumpTargetApi | null,
  ts: number,
): Promise<StoredDumpUpstreamResponse | undefined> => {
  if (targetApi === null || exchange?.response == null) return undefined;
  const { status, headers, body } = exchange.response;
  const rawBytes = decodeDumpBodyBytes(body);
  const contentType = headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';

  if (status >= 200 && status < 300 && isEventStreamMediaType(contentType)) {
    const events: DumpStreamEvent[] = [];
    let errored = false;
    for await (const item of decodeTargetStream(targetApi, rawBytes)) {
      if (!item.ok) {
        errored = true;
        if (item.error.kind === 'protocol' && item.error.event !== undefined) {
          const failureEvent = item.error.event;
          if (
            targetApi === 'openaiResponses'
            && typeof failureEvent.type !== 'string'
            && (isJsonObject(failureEvent.notification) || isJsonObject(failureEvent.failed))
          ) {
            if (isJsonObject(failureEvent.notification)) {
              events.push({ frame: eventFrame(failureEvent.notification), ts });
            }
            if (isJsonObject(failureEvent.failed)) {
              events.push({ frame: eventFrame(failureEvent.failed), ts });
            }
          } else {
            events.push({ frame: eventFrame(failureEvent), ts });
          }
        }
        break;
      }
      events.push({ frame: eventFrame(item.value), ts });
    }
    if (events.length > 0) {
      if (!errored) events.push({ frame: doneFrame(), ts });
      return {
        status,
        headers: headers.map(([k, v]) => [k, v]),
        body: { type: 'stream', events },
      };
    }
  }

  return {
    status,
    headers: headers.map(([k, v]) => [k, v]),
    body: rawBytes.byteLength > 0 ? { type: 'bytes', body: rawBytes } : { type: 'none' },
  };
};

const resolveUpstreamRef = async (
  repo: Pick<Repo, 'upstreams'>,
  id: string | null,
): Promise<DumpUpstreamRef | null> => {
  if (!id) return null;
  const upstream = await repo.upstreams.getById(id);
  if (!upstream) return null;
  return { id: upstream.id, name: upstream.name, kind: upstream.kind, hue: upstream.hue };
};

export class DumpAccumulator {
  readonly http = new HttpCapture();
  private readonly events: DumpStreamEvent[] = [];
  private readonly responseChunks: Uint8Array[] = [];
  private responseChunksByteLength = 0;
  private sentPayloadBytes = 0;
  private model: string | null = null;
  private upstreamId: string | null = null;
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private errorMeta: DumpErrorMeta | null = null;
  private targetApi: DumpTargetApi | null = null;
  private wantsStream = false;
  private ttftMs: number | null = null;
  private readonly metadataPromises: Promise<unknown>[] = [];
  private readonly store = getDumpStore();
  private readonly broker = getDumpBroker();
  private readonly preparedRequestBody: Promise<PreparedDumpRequestBody>;

  constructor(
    private readonly apiKey: DumpApiKeyMeta,
    private readonly requestSnapshot: DumpRequestSnapshot,
    requestBody: Uint8Array,
    private readonly startedAt: number,
    private readonly repo: Pick<Repo, 'upstreams'> = getRepo(),
  ) {
    this.preparedRequestBody = this.store.prepareRequestBody(requestBody);
    // Avoid premature unhandledRejection while the upstream call is still running;
    // `write()` awaits `this.preparedRequestBody` directly so any error surfaces
    // to the host's waitUntil background error path.
    void this.preparedRequestBody.catch(() => undefined);
  }

  requestedModel(model: string): void {
    this.model = model;
  }

  setWantsStream(wantsStream: boolean): void {
    this.wantsStream = wantsStream;
  }

  setTtftMs(ttftMs: number | null): void {
    // First-write-wins so later ReAct rounds do not overwrite Round 1 TTFT.
    if (this.ttftMs === null && ttftMs !== null) {
      this.ttftMs = ttftMs;
    }
  }

  setSelectedCandidate(candidate: {
    readonly upstreamId: string;
    readonly model: string;
    readonly targetApi?: DumpTargetApi | null;
  }): void {
    this.upstreamId = candidate.upstreamId;
    this.model = candidate.model;
    if (candidate.targetApi !== undefined) {
      this.targetApi = candidate.targetApi;
    }
  }

  setUsage(identity: TelemetryModelIdentity, usage: TokenUsage | null): void {
    this.model = identity.model;
    this.upstreamId = identity.upstream;
    this.inputTokens = tokenUsageInput(usage);
    this.outputTokens = usage?.output ?? null;
  }

  error(kind: 'upstream' | 'gateway', upstream?: string): void {
    this.errorMeta = { kind };
    if (upstream !== undefined) this.upstreamId = upstream;
  }

  failed(reason: unknown): void {
    this.errorMeta = { kind: 'failed', reason: typeof reason === 'string' ? reason : oneLineError(reason) };
  }

  markComplete(): void {
    this.http.markComplete();
  }

  clientFrame(frame: ProtocolFrame<unknown>): void {
    this.events.push({ frame, ts: Date.now() - this.startedAt });
  }

  recordResponseBodyChunk(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.responseChunks.push(chunk.slice());
    this.responseChunksByteLength += chunk.byteLength;
  }

  recordSentPayloadBytes(byteLength: number): void {
    this.sentPayloadBytes += byteLength;
  }

  setMetadataPromise(promise: Promise<unknown>): void {
    void promise.catch(() => undefined);
    this.metadataPromises.push(promise);
  }

  async write(response: DumpWriteResponseInput): Promise<void> {
    if (this.metadataPromises.length > 0) {
      await Promise.all(this.metadataPromises);
    }

    const completedAt = Date.now();
    const recordId = ulid(completedAt);
    const rawCaptured = response.rawCaptured ?? this.requestSnapshot.method !== 'WS';
    const streamError = response.streamError ?? null;
    if (streamError === null && this.errorMeta === null && this.requestSnapshot.streamError === null) {
      this.http.markComplete();
    }

    const responseBytes = concatChunks(this.responseChunks, this.responseChunksByteLength);
    const payloadBytes = rawCaptured ? responseBytes.byteLength : this.sentPayloadBytes;

    const responseBody: StoredDumpResponseBody = this.events.length > 0
      ? { type: 'stream', events: this.events }
      : responseBytes.byteLength > 0 || streamError !== null
        ? { type: 'bytes', body: responseBytes }
        : { type: 'none' };

    const lastExchange = this.http.exchanges.at(-1);
    const upstream = await deriveUpstreamResponseFromExchange(
      lastExchange,
      this.targetApi,
      Math.max(0, completedAt - this.startedAt),
    );

    const meta: DumpMetadata = {
      id: recordId,
      startedAt: this.startedAt,
      completedAt,
      method: this.requestSnapshot.method,
      path: this.requestSnapshot.path,
      status: response.status,
      upstream: await resolveUpstreamRef(this.repo, this.upstreamId ?? lastExchange?.upstreamId ?? null),
      model: this.model,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      requestBytes: this.requestSnapshot.bodyByteLength,
      responseBytes: payloadBytes,
      durationMs: completedAt - this.startedAt,
      ttftMs: this.wantsStream ? this.ttftMs : null,
      error: this.errorMeta
        ?? (this.requestSnapshot.streamError !== null ? { kind: 'failed', reason: this.requestSnapshot.streamError } : null)
        ?? (streamError !== null ? { kind: 'failed', reason: streamError } : null),
      targetApi: this.targetApi,
    };

    const record: DumpWriteRecord = {
      capture: {
        exchanges: this.http.exchanges,
        ...(rawCaptured ? {
          response: {
            body: encodeBodyForWire(
              responseBytes,
              response.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '',
            ),
            complete: streamError === null,
            error: streamError,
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

    await this.store.put(this.apiKey.id, record);
    await this.broker.publish(this.apiKey.id, meta);
  }
}

export interface OpenDumpAccumulatorOptions {
  readonly apiKey: DumpApiKeyMeta;
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly requestBody: Uint8Array;
  readonly requestStreamError?: string | null;
  readonly startedAt?: number;
  readonly repo?: Pick<Repo, 'upstreams'>;
}

export const openDumpAccumulator = (options: OpenDumpAccumulatorOptions): DumpAccumulator | null => {
  if (options.apiKey.dumpRetentionSeconds === null) return null;
  const requestSnapshot: DumpRequestSnapshot = {
    method: options.method,
    path: options.path,
    headers: options.headers,
    bodyByteLength: options.requestBody.byteLength,
    streamError: options.requestStreamError ?? null,
  };
  return new DumpAccumulator(
    options.apiKey,
    requestSnapshot,
    options.requestBody,
    options.startedAt ?? Date.now(),
    options.repo,
  );
};
