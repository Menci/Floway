import { openDumpAccumulator } from '../../dump/accumulator.ts';
import { apiKeyFromContext, type AuthedContext, userFromContext } from '../../middleware/auth.ts';
import { getRepo } from '../../repo/index.ts';
import type { Repo } from '../../repo/types.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import type { GatewayAuth, SelectedCandidate, UsageEntry } from '../pipelines/common/facts.ts';
import { allowsBody } from '../pipelines/common/lib/allows-body.ts';
import { type InboundRequestBody, readInboundRequestBody } from '../pipelines/common/lib/body-reader.ts';
import { httpHeadersToPairs, webHeadersToPairs } from '../pipelines/common/lib/headers.ts';
import { dumpTokenUsageFromEntry } from '../pipelines/common/lib/usage.ts';
import {
  createGatewayServices,
  type GatewayServices,
  type LocalWebSearchService,
} from '../pipelines/common/services.ts';
import {
  headersFromWeb,
  headersToWeb,
  type HttpHeaders,
  type HttpResponseFact,
  type HttpStreamError,
} from '@floway-dev/http';
import {
  createHostScope,
  type Deferred,
  type Entry,
  type Result,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export interface HttpPipelineEntryInput {
  readonly 'http.url': string;
  readonly 'http.method': string;
  readonly 'http.headers': HttpHeaders;
  readonly 'http.body': Uint8Array | null;
  readonly 'serve.startedAt': number;
  readonly auth: GatewayAuth;
}

export interface HttpPipelineEntryOutput {
  readonly http: HttpResponseFact | null;
  readonly selectedCandidate?: SelectedCandidate;
  readonly usage?: Deferred<readonly UsageEntry[]>;
}

export type HttpPipelineEntry = Entry<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;

export interface ServePipelineHttpOptions {
  readonly entry: HttpPipelineEntry;
  readonly panicResponse: (error: unknown) => Response;
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly repo?: Repo;
  readonly imageProcessor?: ImageProcessor;
  readonly localWebSearch?: LocalWebSearchService;
  readonly waitUntil?: (work: Promise<unknown>) => void;
  readonly runtimeLocation?: string;
  readonly services?: GatewayServices;
}

const oneLineError = (error: unknown): string => {
  const msg = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

const toBodyBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);

// Protocol-agnostic HTTP pipeline host. Passes the external request signal
// directly to `createHostScope`, enforces `allowsBody(status)` once at the HTTP
// boundary, taps streaming bytes inside one `ReadableStream` for request dumps,
// and delegates pre-header panics to the route table's pure `panicResponse`.
export const servePipelineHttp = async (
  c: AuthedContext,
  options: ServePipelineHttpOptions,
): Promise<Response> => {
  const apiKey = apiKeyFromContext(c);
  const user = userFromContext(c);
  const repo = options.repo ?? getRepo();
  const waitUntil = options.waitUntil ?? backgroundSchedulerFromContext(c);
  const runtimeLocation = options.runtimeLocation ?? getRuntimeLocation(c.req.raw);

  const startedAt = Date.now();
  const url = c.req.url;
  const method = c.req.method;
  const parsedUrl = new URL(url);
  const headers = headersFromWeb(c.req.raw.headers);
  const hasRawBody = c.req.raw.body !== null;
  let requestBody: InboundRequestBody | null = await readInboundRequestBody(c.req.raw);

  const dump = openDumpAccumulator({
    apiKey,
    method,
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    headers: httpHeadersToPairs(headers),
    requestBody: requestBody.bytes,
    requestStreamError: requestBody.streamError,
    startedAt,
    repo,
  });

  const services = options.services ?? createGatewayServices({
    repo,
    runtimeLocation,
    plugins: options.plugins,
    serverSecret: apiKey.serverSecret,
    dump,
    ...(options.imageProcessor !== undefined ? { imageProcessor: options.imageProcessor } : {}),
    ...(options.localWebSearch !== undefined ? { localWebSearch: options.localWebSearch } : {}),
  });

  const host = createHostScope({
    signal: c.req.raw.signal,
    waitUntil,
  });

  const call = host.run(
    options.entry,
    {
      'http.url': url,
      'http.method': method,
      'http.headers': headers,
      'http.body': hasRawBody ? requestBody.bytes : null,
      'serve.startedAt': startedAt,
      auth: { apiKey, user },
    },
    { services },
  );
  // Release the raw upload bytes from the host closure before awaiting the
  // pipeline call so large request bodies are not pinned across upstream I/O.
  requestBody.bytes = new Uint8Array(0);
  requestBody = null;

  let answer: HttpPipelineEntryOutput;
  try {
    answer = await call;
  } catch (panic) {
    host.abort(call, panic).discard();
    host.close();
    const response = options.panicResponse(panic);
    if (dump !== null) {
      dump.failed(panic);
      const rendered = new Uint8Array(await response.clone().arrayBuffer());
      dump.recordResponseBodyChunk(rendered);
      waitUntil(dump.write({
        status: response.status,
        headers: webHeadersToPairs(response.headers),
      }));
    }
    return response;
  }

  if (dump !== null) {
    if (answer.selectedCandidate !== undefined) {
      dump.setSelectedCandidate({
        upstreamId: answer.selectedCandidate.upstream.id,
        model: answer.selectedCandidate.model.id,
        targetApi: answer.selectedCandidate.targetApi ?? null,
      });
    }
    if (answer.usage !== undefined) {
      const usageRead = host.read(answer.usage);
      waitUntil(usageRead.then(() => undefined));
      dump.setMetadataPromise(
        usageRead.then(
          entries => {
            const last = entries.at(-1);
            if (last !== undefined) {
              dump.setUsage(last.modelIdentity, dumpTokenUsageFromEntry(last));
            }
          },
          () => undefined,
        ),
      );
    }
  }

  if (answer.http === null) {
    const missingError = new Error('HTTP pipeline entry exited without an HTTP response');
    host.abort(call, missingError).discard();
    host.close();
    const response = options.panicResponse(missingError);
    if (dump !== null) {
      dump.failed(missingError);
      const rendered = new Uint8Array(await response.clone().arrayBuffer());
      dump.recordResponseBodyChunk(rendered);
      waitUntil(dump.write({
        status: response.status,
        headers: webHeadersToPairs(response.headers),
      }));
    }
    return response;
  }

  const { status } = answer.http;
  const responseHeaders = headersToWeb(answer.http.headers);
  const responseHeaderPairs = webHeadersToPairs(responseHeaders);
  const bodyAllowed = allowsBody(status);
  const rawBody = answer.http.body;

  if (rawBody === null || rawBody instanceof Uint8Array || !bodyAllowed) {
    const bodyForClient = bodyAllowed && rawBody instanceof Uint8Array ? toBodyBuffer(rawBody) : null;
    if (bodyForClient !== null) {
      dump?.recordResponseBodyChunk(bodyForClient);
    }
    // If a non-body status returned a live stream handle, abort to cancel it;
    // otherwise discard the call cleanly so any deferred usage drains in waitUntil.
    if (!bodyAllowed && rawBody !== null && !(rawBody instanceof Uint8Array)) {
      host.abort(call).discard();
    } else {
      host.discard(call);
    }
    host.close();
    if (dump !== null) {
      waitUntil(dump.write({
        status,
        headers: responseHeaderPairs,
      }));
    }
    return new Response(bodyForClient, { status, headers: responseHeaders });
  }

  const cursor = host.read(rawBody);
  let finalized = false;

  const finalizeStream = (streamError: string | null): void => {
    if (finalized) return;
    finalized = true;
    host.abort(call).discard();
    host.close();
    if (dump !== null) {
      waitUntil(dump.write({
        status,
        headers: responseHeaderPairs,
        streamError,
      }));
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    pull: async controller => {
      for (;;) {
        let step: IteratorResult<Result<Uint8Array, HttpStreamError>, void>;
        try {
          step = await cursor.next();
        } catch (panic) {
          if (finalized) {
            waitUntil(Promise.reject(panic));
            return;
          }
          dump?.failed(panic);
          finalizeStream(oneLineError(panic));
          controller.error(panic);
          return;
        }
        if (finalized) return;

        if (step.done) {
          controller.close();
          finalizeStream(null);
          return;
        }
        if (!step.value.ok) {
          const streamErr = step.value.error;
          dump?.failed(streamErr.message);
          finalizeStream(streamErr.message);
          controller.error(
            streamErr.cause instanceof Error
              ? streamErr.cause
              : new Error(streamErr.message, { cause: streamErr.cause }),
          );
          return;
        }
        if (step.value.value.byteLength > 0) {
          dump?.recordResponseBodyChunk(step.value.value);
          controller.enqueue(step.value.value);
          return;
        }
      }
    },
    cancel: reason => {
      cursor.discard();
      finalizeStream(reason === undefined ? null : oneLineError(reason));
    },
  });

  return new Response(readable, { status, headers: responseHeaders });
};
