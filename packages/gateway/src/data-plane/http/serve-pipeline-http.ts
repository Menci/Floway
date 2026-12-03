import { openDumpAccumulator } from '../../dump/accumulator.ts';
import { apiKeyFromContext, type AuthedContext, userFromContext } from '../../middleware/auth.ts';
import type { Repo } from '../../repo/types.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import type {
  HttpPipelineEntry,
  HttpPipelineEntryOutput,
} from '../pipelines/common/facts.ts';
import { allowsBody } from '../pipelines/common/lib/allows-body.ts';
import {
  type InboundRequestBody,
  oneLineError,
  readInboundRequestBody,
  toBodyBuffer,
} from '../pipelines/common/lib/body-reader.ts';
import { httpHeadersToPairs, webHeadersToPairs } from '../pipelines/common/lib/headers.ts';
import { dumpTokenUsageFromEntry } from '../pipelines/common/lib/usage-normalization.ts';
import {
  createGatewayServices,
  toGatewayRequestAuth,
  type GatewayServices,
  type LocalWebSearchService,
} from '../pipelines/common/services.ts';
import {
  headersFromWeb,
  headersToWeb,
  type HttpStreamError,
} from '@floway-dev/http';
import {
  createHostScope,
  type Result,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export interface ServePipelineHttpOptions {
  readonly entry: HttpPipelineEntry;
  readonly panicResponse: (error: unknown) => Response;
  readonly plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>;
  readonly repo: Repo;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly imageProcessor?: ImageProcessor;
  readonly localWebSearch?: LocalWebSearchService;
  readonly runtimeLocation?: string;
  readonly services?: GatewayServices;
  readonly onPanic?: (error: unknown) => void;
}

// Protocol-agnostic HTTP pipeline host. Passes the external request signal
// directly to `createHostScope`, enforces `allowsBody(status)` once at the HTTP
// boundary, taps streaming bytes inside one `ReadableStream` for request dumps,
// aborts and discards the run across both buffered and streaming completions,
// and delegates pre-header panics to the route table's pure `panicResponse`.
export const servePipelineHttp = async (
  c: AuthedContext,
  options: ServePipelineHttpOptions,
): Promise<Response> => {
  const apiKey = apiKeyFromContext(c);
  const user = userFromContext(c);
  const { repo, waitUntil } = options;
  const runtimeLocation = options.runtimeLocation ?? getRuntimeLocation(c.req.raw);
  const onPanic = options.onPanic ?? (error => console.error('[http-pipeline]', error));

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

  const host = createHostScope({
    signal: c.req.raw.signal,
    waitUntil,
  });

  let call: Promise<HttpPipelineEntryOutput> | undefined;
  let hostClosed = false;

  const renderPreHeaderPanic = async (error: unknown): Promise<Response> => {
    if (!hostClosed) {
      hostClosed = true;
      if (call !== undefined) {
        host.abort(call, error).discard();
      }
      host.close();
    }
    onPanic(error);
    const response = options.panicResponse(error);
    if (dump !== null) {
      dump.failed(error);
      const rendered = new Uint8Array(await response.clone().arrayBuffer());
      dump.recordResponseBodyChunk(rendered);
      waitUntil(dump.write({
        status: response.status,
        headers: webHeadersToPairs(response.headers),
      }));
    }
    return response;
  };

  try {
    const services = options.services ?? createGatewayServices({
      auth: toGatewayRequestAuth(apiKey, user),
      repo,
      runtimeLocation,
      plugins: options.plugins,
      serverSecret: apiKey.serverSecret,
      dump,
      ...(options.imageProcessor !== undefined ? { imageProcessor: options.imageProcessor } : {}),
      ...(options.localWebSearch !== undefined ? { localWebSearch: options.localWebSearch } : {}),
    });

    const activeCall = host.run(
      options.entry,
      {
        'http.url': url,
        'http.method': method,
        'http.headers': headers,
        'http.body': hasRawBody ? requestBody.bytes : null,
        'serve.startedAt': startedAt,
      },
      { services },
    );
    call = activeCall;
    // Release raw client upload bytes immediately upon handoff so large request
    // bodies are not pinned in this closure across `await activeCall`.
    requestBody.bytes = new Uint8Array(0);
    requestBody = null;

    const answer = await activeCall;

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
      throw new Error('HTTP pipeline entry exited without an HTTP response');
    }

    const { status } = answer.http;
    const responseHeaders = headersToWeb(answer.http.headers);
    const responseHeaderPairs = webHeadersToPairs(responseHeaders);
    const bodyAllowed = allowsBody(status);
    const rawBody = answer.http.body;

    if (rawBody === null || rawBody instanceof Uint8Array || !bodyAllowed) {
      const bodyForClient = bodyAllowed && rawBody instanceof Uint8Array ? toBodyBuffer(rawBody) : null;
      const response = new Response(bodyForClient, { status, headers: responseHeaders });
      if (bodyForClient !== null) {
        dump?.recordResponseBodyChunk(bodyForClient);
      }
      // Abort and discard even on buffered/scalar or null-body responses so any
      // hanging upstream I/O or keep-alive tail is cancelled cleanly before close.
      hostClosed = true;
      host.abort(activeCall).discard();
      host.close();
      if (dump !== null) {
        waitUntil(dump.write({
          status,
          headers: responseHeaderPairs,
        }));
      }
      return response;
    }

    const cursor = host.read(rawBody);
    let finalized = false;

    const finalizeStream = (streamError: string | null): void => {
      if (finalized) return;
      finalized = true;
      hostClosed = true;
      host.abort(activeCall).discard();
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
            onPanic(panic);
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
        if (finalized) return;
        finalizeStream(reason === undefined ? null : oneLineError(reason));
      },
    });

    return new Response(readable, { status, headers: responseHeaders });
  } catch (error) {
    return await renderPreHeaderPanic(error);
  }
};
