import type { Context } from 'hono';

import { attemptTtftMs, type AttemptTiming } from './attempt-timing.ts';
import { HttpCapture } from './http-capture.ts';
import { getDumpBroker, getDumpStore } from './registry.ts';
import type { RequestBody } from './request-body.ts';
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
import type { BackgroundScheduler } from '@floway-dev/platform';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import {
  decodeForgivingBase64,
  doneFrame,
  eventFrame,
  isEventStreamMediaType,
  type ProtocolByteStream,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import { decodeGeminiGenerateContentStream } from '@floway-dev/protocols/gemini-generate-content';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import type { ChatTargetApi, TelemetryModelIdentity } from '@floway-dev/upstream';

// Frozen at dump open so `write` never has to re-read a stream the handler
// already consumed.
interface RequestSnapshot {
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly bodyByteLength: number;
  readonly streamError: string | null;
}

interface ResponseSnapshot {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly rawCaptured: boolean;
  readonly bytes: Uint8Array;
  readonly payloadBytes: number;
  readonly streamError: string | null;
}

interface CandidateIdentity {
  readonly upstream: { readonly id: string };
  readonly model: { readonly id: string };
  readonly targetApi?: ChatTargetApi;
}

type HeaderLines = ReadonlyArray<readonly [string, string]>;
type StatusFinalization = [status: number, headers: HeaderLines, metadata?: Promise<void> | undefined];
type ResponseFinalization = [response: Response, metadata?: Promise<void> | undefined];

const utf8Encoder = new TextEncoder();

const isStatusFinalization = (args: StatusFinalization | ResponseFinalization): args is StatusFinalization =>
  typeof args[0] === 'number';

// Disjoint per-category input counts; missing categories stay null (not
// measured) instead of zero so a recorded zero genuinely means upstream
// reported zero.
const tokenUsageInput = (usage: TokenUsage | null): number | null => {
  if (!usage) return null;
  const { input, input_cache_read, input_cache_write, input_cache_write_1h, input_image } = usage;
  if (
    input === undefined
    && input_cache_read === undefined
    && input_cache_write === undefined
    && input_cache_write_1h === undefined
    && input_image === undefined
  ) return null;
  return (input ?? 0)
    + (input_cache_read ?? 0)
    + (input_cache_write ?? 0)
    + (input_cache_write_1h ?? 0)
    + (input_image ?? 0);
};

const tokenUsageOutput = (usage: TokenUsage | null): number | null => {
  if (!usage) return null;
  const { output, output_image } = usage;
  if (output === undefined && output_image === undefined) return null;
  return (output ?? 0) + (output_image ?? 0);
};

const oneLineError = (err: unknown): string => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

const headerPairs = (headers: Headers): Array<[string, string]> => {
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => { pairs.push([name, value]); });
  return pairs;
};

const contentTypeOf = (headers: ReadonlyArray<readonly [string, string]>): string =>
  headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';

const decodeCapturedBody = (body: DumpBody): Uint8Array =>
  body.encoding === 'utf8' ? utf8Encoder.encode(body.data) : decodeForgivingBase64(body.data);

const decodeTargetApiStream = (
  targetApi: ChatTargetApi,
  source: ProtocolByteStream<never>,
): AsyncIterable<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown }> => {
  switch (targetApi) {
  case 'anthropicMessages':
    return decodeAnthropicMessagesStream(source);
  case 'geminiGenerateContent':
    return decodeGeminiGenerateContentStream(source);
  case 'openaiChatCompletions':
    return decodeOpenAIChatCompletionsStream(source);
  case 'openaiResponses':
    return decodeOpenAIResponsesStream(source);
  }
};

// Derive the pre-translation upstream response offline from the last captured
// HTTP exchange. Native and non-chat turns keep `targetApi === null` and omit
// this field.
const deriveUpstreamResponse = async (
  targetApi: ChatTargetApi | null,
  exchange: DumpCapture['exchanges'][number] | undefined,
  ts: number,
): Promise<StoredDumpUpstreamResponse | undefined> => {
  if (targetApi === null || exchange?.response == null) return undefined;
  const { status, headers: rawHeaders, body: wireBody, complete } = exchange.response;
  const headers: Array<[string, string]> = rawHeaders.map(([name, value]) => [name, value]);
  const bytes = decodeCapturedBody(wireBody);

  if (status >= 200 && status < 300 && isEventStreamMediaType(contentTypeOf(headers))) {
    if (bytes.byteLength === 0) return undefined;
    const source: ProtocolByteStream<never> = (async function* () {
      yield { ok: true as const, value: bytes };
    })();
    const events: DumpStreamEvent[] = [];
    let clean = true;
    for await (const item of decodeTargetApiStream(targetApi, source)) {
      if (!item.ok) {
        clean = false;
        break;
      }
      events.push({ frame: eventFrame(item.value), ts });
    }
    if (clean && complete) {
      events.push({ frame: doneFrame(), ts });
    }
    if (events.length > 0) {
      return { status, headers, body: { type: 'stream', events } };
    }
    return { status, headers, body: { type: 'bytes', body: bytes } };
  }

  return {
    status,
    headers,
    body: bytes.byteLength === 0 ? { type: 'none' } : { type: 'bytes', body: bytes },
  };
};

const resolveUpstreamRef = async (repo: Repo, id: string | null): Promise<DumpUpstreamRef | null> => {
  if (!id) return null;
  const upstream = await repo.upstreams.getById(id);
  if (!upstream) return null;
  return { id: upstream.id, name: upstream.name, kind: upstream.kind, hue: upstream.hue };
};

export class DumpAccumulator {
  readonly http = new HttpCapture();
  private readonly events: DumpStreamEvent[] = [];
  private sentPayloadBytes = 0;
  private model: string | null = null;
  private upstreamId: string | null = null;
  private targetApi: ChatTargetApi | null = null;
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private errorMeta: DumpErrorMeta | null = null;
  private readonly preparedRequestBody: Promise<PreparedDumpRequestBody>;

  constructor(
    private readonly apiKey: ApiKey,
    private readonly requestSnapshot: RequestSnapshot,
    requestBody: Uint8Array,
    private readonly startedAt: number,
    private readonly backgroundScheduler: BackgroundScheduler,
    private readonly wantsStream: boolean = false,
    private readonly timing: AttemptTiming = { upstreamCallStartedAt: null, firstOutputTokenAt: null },
    private readonly repo?: Repo,
  ) {
    this.preparedRequestBody = getDumpStore().prepareRequestBody(requestBody);
    // Preparation starts eagerly. Observe rejection until finalization awaits
    // the original promise through the background scheduler.
    void this.preparedRequestBody.catch(() => {});
  }

  requestedModel(model: string): void {
    this.model = model;
  }

  firstOutput(startedAt: number): void {
    if (this.timing.firstOutputTokenAt !== null) return;
    this.timing.upstreamCallStartedAt = startedAt;
    this.timing.firstOutputTokenAt = performance.now();
  }

  selectCandidate(candidate: CandidateIdentity): void {
    this.model = candidate.model.id;
    this.upstreamId = candidate.upstream.id;
    this.targetApi = candidate.targetApi ?? null;
  }

  addUsage(usage: TokenUsage | null): void {
    const input = tokenUsageInput(usage);
    if (input !== null) this.inputTokens = (this.inputTokens ?? 0) + input;
    const output = tokenUsageOutput(usage);
    if (output !== null) this.outputTokens = (this.outputTokens ?? 0) + output;
  }

  error(kind: 'upstream' | 'gateway', upstream?: string): void {
    this.errorMeta = { kind };
    if (upstream !== undefined) this.upstreamId = upstream;
  }

  failed(reason: unknown): void {
    this.errorMeta = { kind: 'failed', reason: typeof reason === 'string' ? reason : oneLineError(reason) };
  }

  markFailedIfUnset(reason: unknown): void {
    if (this.errorMeta === null) this.failed(reason);
  }

  clientFrame(frame: ProtocolFrame<unknown>): void {
    this.events.push({ frame, ts: Date.now() - this.startedAt });
  }

  recordSentPayloadBytes(byteLength: number): void {
    this.sentPayloadBytes += byteLength;
  }

  success(
    identity: Pick<TelemetryModelIdentity, 'model' | 'upstream'>,
    usage: TokenUsage | null,
    targetApi?: ChatTargetApi,
  ): void {
    this.model = identity.model;
    this.upstreamId = identity.upstream;
    if (targetApi !== undefined) this.targetApi = targetApi;
    this.addUsage(usage);
  }

  // Capture HTTP bytes on delivery so recording does not keep a canceled
  // client response alive. WebSocket callers have already sent their frames.
  finalize(status: number, headers: HeaderLines, metadata?: Promise<void>): void;
  finalize(response: Response, metadata?: Promise<void>): Response;
  finalize(...args: StatusFinalization | ResponseFinalization): void | Response {
    if (isStatusFinalization(args)) {
      const [status, headers, metadata] = args;
      void metadata?.catch(() => undefined);
      this.backgroundScheduler(this.write({
        status,
        headers: headers.map(([k, v]) => [k, v]),
        rawCaptured: this.requestSnapshot.method !== 'WS',
        bytes: new Uint8Array(),
        payloadBytes: this.sentPayloadBytes,
        streamError: null,
      }, metadata));
      return;
    }

    const [response, metadata] = args;
    const responseStatus = response.status;
    const responseHeaders = headerPairs(response.headers);

    if (response.body === null) {
      this.finalize(responseStatus, responseHeaders, metadata);
      return response;
    }

    const reader = response.body.getReader();
    const captured = Promise.withResolvers<string | null>();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let cancelled = false;
    let finished = false;
    let streamFailure: unknown;
    let hasStreamFailure = false;
    let outputController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const finish = (streamError: string | null): void => {
      if (finished) return;
      finished = true;
      reader.releaseLock();
      captured.resolve(streamError);
    };
    void reader.closed.then(undefined, error => {
      if (cancelled || finished) return;
      streamFailure = error;
      hasStreamFailure = true;
      finish(oneLineError(error));
      try {
        outputController?.error(error);
      } catch {
        // Output controller may already be closed or errored.
      }
    });
    const forClient = new ReadableStream<Uint8Array>({
      start(output) {
        outputController = output;
      },
      async pull(output) {
        if (cancelled || finished) {
          if (hasStreamFailure) output.error(streamFailure);
          else output.close();
          return;
        }
        try {
          const item = await reader.read();
          if (cancelled || finished) return;
          if (item.done) {
            output.close();
            finish(null);
          } else {
            chunks.push(item.value.slice());
            total += item.value.byteLength;
            output.enqueue(item.value);
          }
        } catch (error) {
          if (cancelled || finished) return;
          output.error(error);
          finish(oneLineError(error));
        }
      },
      async cancel(reason) {
        if (cancelled || finished) return;
        cancelled = true;
        try {
          await reader.cancel(reason);
        } finally {
          finish(reason === undefined ? 'Client canceled response' : oneLineError(reason));
        }
      },
    }, { highWaterMark: 0 });
    // The metadata dependency may reject before the captured body finishes.
    void metadata?.catch(() => undefined);
    this.backgroundScheduler((async () => {
      const streamError = await captured.promise;
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      await this.write({
        status: responseStatus,
        headers: responseHeaders,
        rawCaptured: true,
        bytes,
        payloadBytes: bytes.byteLength,
        streamError,
      }, metadata);
    })());

    return new Response(forClient, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  private async write(response: ResponseSnapshot, metadata?: Promise<void>): Promise<void> {
    // ULID-from-completedAt keeps ids increasing with row creation time; the
    // random tail provides the deterministic tie-breaker for one millisecond.
    const completedAt = Date.now();
    const recordId = ulid(completedAt);

    // A rejected usage or metadata deferred (for example after a mid-stream
    // panic) must never drop the dump record; preserve available candidate and
    // error metadata and still persist to storage and broker.
    if (metadata !== undefined) {
      try {
        await metadata;
      } catch (error) {
        this.markFailedIfUnset(error);
      }
    }

    // Prefer the accumulator's frame log so dumps reflect the gateway's
    // frame sequence regardless of negotiated wire shape; passthrough
    // endpoints with no frames fall back to captured bytes.
    const responseBody: StoredDumpResponseBody = this.events.length > 0
      ? { type: 'stream', events: this.events }
      : response.bytes.byteLength > 0 || response.streamError !== null
        ? { type: 'bytes', body: response.bytes }
        : { type: 'none' };

    const ttftMs = this.wantsStream ? attemptTtftMs(this.timing) : null;
    const repo = this.repo ?? getRepo();
    const lastExchange = this.http.exchanges.at(-1);
    const [upstreamRef, upstream] = await Promise.all([
      resolveUpstreamRef(repo, this.upstreamId ?? lastExchange?.upstreamId ?? null),
      deriveUpstreamResponse(this.targetApi, lastExchange, completedAt - this.startedAt),
    ]);

    const meta: DumpMetadata = {
      id: recordId,
      startedAt: this.startedAt,
      completedAt,
      method: this.requestSnapshot.method,
      path: this.requestSnapshot.path,
      status: response.status,
      upstream: upstreamRef,
      model: this.model,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      requestBytes: this.requestSnapshot.bodyByteLength,
      responseBytes: response.payloadBytes,
      durationMs: completedAt - this.startedAt,
      ttftMs,
      error: this.errorMeta
        ?? (this.requestSnapshot.streamError !== null ? { kind: 'failed', reason: this.requestSnapshot.streamError } : null)
        ?? (response.streamError !== null ? { kind: 'failed', reason: response.streamError } : null),
      targetApi: this.targetApi,
    };

    // Commit the row before publishing so subscribers fetching detail off the meta frame find it.
    const record: DumpWriteRecord = {
      capture: {
        exchanges: this.http.exchanges,
        ...(response.rawCaptured ? {
          response: {
            body: encodeBodyForWire(response.bytes, contentTypeOf(response.headers)),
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
    await getDumpStore().put(this.apiKey.id, record);
    await getDumpBroker().publish(this.apiKey.id, meta);
  }
}

// Returns null when the api key opts out of dumps; callers then skip all
// per-request dump work. `method` is passed explicitly rather than read
// off the request so the WebSocket OpenAI Responses path can record each turn
// as `WS /v1/responses` rather than the upgrade's `GET`.
export const openDumpAccumulator = (
  c: Context,
  method: string,
  apiKey: ApiKey,
  requestBody: RequestBody,
  backgroundScheduler: BackgroundScheduler,
  wantsStream: boolean = false,
  timing?: AttemptTiming,
  repo?: Repo,
): DumpAccumulator | null => {
  if (apiKey.dumpRetentionSeconds === null) return null;
  const requestSnapshot: RequestSnapshot = {
    method,
    path: c.req.path,
    headers: headerPairs(c.req.raw.headers),
    bodyByteLength: requestBody.bytes.byteLength,
    streamError: requestBody.streamError,
  };
  return new DumpAccumulator(apiKey, requestSnapshot, requestBody.bytes, Date.now(), backgroundScheduler, wantsStream, timing, repo);
};
