import type { Next } from 'hono';

import {
  concatByteChunks,
  createAfterDrainRegistry,
  createGatewayServices,
  filterResponseHeaders,
  toOwnedBytes,
  type AfterDrainRegistry,
  type DataPlaneWithUpstreamKind,
  type GatewayAuth,
  type GatewayServices,
  type HostErrorRenderer,
  type InboundHttpBodyReadError,
  type InboundHttpBufferedResponse,
  type InboundHttpGatewayErrorBody,
  type InboundHttpRawBody,
  type InboundHttpRequest,
  type InboundHttpResponse,
  type InboundHttpResponseBody,
} from '../pipelines/common/index.ts';
import { isFlowayAuthHeader } from '@floway-dev/gateway-contracts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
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
  createHostScope,
  createStream,
  err,
  filterHeaders,
  headersFromWebHeaders,
  headersToPlainEntries,
  isStream,
  ok,
  type CompiledPipeline,
  type HostScope,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import { UpstreamContractError } from '@floway-dev/upstream';

export const stripFlowayAuthHeaders = (headers: HttpHeaders): HttpHeaders =>
  filterHeaders(headers, name => !isFlowayAuthHeader(name));

export const webHeaderPairs = (headers: Headers): Array<[string, string]> => {
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => { pairs.push([name, value]); });
  return pairs;
};

// HTTP status codes that prohibit a response body (RFC 9110 §6.4.1).
// Enforced once at the HTTP host boundary.
const allowsBody = (status: number): boolean =>
  status !== 204 && status !== 205 && status !== 304 && (status < 100 || status >= 200);

export const renderBufferedInboundHttpResponse = (response: InboundHttpBufferedResponse): Response => {
  const { head, body } = response['inbound.http.response'];
  const headers = headersToPlainEntries(head.headers);
  const allowedBytes = allowsBody(head.status) && body !== null ? toOwnedBytes(body) : null;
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

const isInboundHttpGatewayErrorBody = (
  body: InboundHttpResponseBody,
): body is InboundHttpGatewayErrorBody =>
  body !== null && !(body instanceof Uint8Array) && !isStream(body);

const createInboundRawBodyStream = (
  host: HostScope,
  rawBody: ReadableStream<Uint8Array> | null,
  bodySignal: AbortSignal,
): InboundHttpRawBody => {
  if (rawBody === null) return null;
  return createStream<Result<Uint8Array, InboundHttpBodyReadError>>(host, producer =>
    (async function* () {
      const reader = rawBody.getReader();
      const isStopped = (): boolean => producer.signal.aborted || bodySignal.aborted;
      const onAbort = (): void => {
        const reason = producer.signal.aborted ? producer.signal.reason : bodySignal.reason;
        void reader.cancel(reason).catch(() => {});
      };
      if (isStopped()) {
        onAbort();
        reader.releaseLock();
        return;
      }
      producer.signal.addEventListener('abort', onAbort, { once: true });
      bodySignal.addEventListener('abort', onAbort, { once: true });
      try {
        while (!isStopped()) {
          let step: ReadableStreamReadResult<Uint8Array>;
          try {
            step = await reader.read();
          } catch (error) {
            if (isStopped()) return;
            yield err({
              kind: 'read_error',
              error,
            });
            return;
          }
          if (step.done) return;
          if (step.value.byteLength > 0) yield ok(step.value);
        }
      } finally {
        producer.signal.removeEventListener('abort', onAbort);
        bodySignal.removeEventListener('abort', onAbort);
        reader.releaseLock();
      }
    })(), {
    onDisposeUnopened: () => {
      void rawBody.cancel().catch(() => {});
    },
  });
};

type DumpWriteSnapshot = Parameters<DumpAccumulator['writeCaptured']>[0];

const schedulePostRequestWork = (
  runDump: (() => Promise<void>) | null,
  afterDrain: AfterDrainRegistry,
  drainHost: () => Promise<void>,
  waitUntil: BackgroundScheduler,
): void => {
  if (runDump === null && !afterDrain.hasPending()) return;
  const tracked = (async () => {
    // Detached workers, async stream disposal, and cancelled calls may still
    // update the dump or use resources released by `afterDrain` until drained.
    await drainHost();
    try {
      await runDump?.();
    } finally {
      await afterDrain.runAll();
    }
  })();
  tracked.then(undefined, () => {});
  waitUntil(tracked);
};

const submitPostRequestWrite = (
  dump: DumpAccumulator | null,
  buildSnapshot: () => DumpWriteSnapshot,
  afterDrain: AfterDrainRegistry,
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
  schedulePostRequestWork(runDump, afterDrain, drainHost, waitUntil);
};

const submitPostRequestDiscard = (
  dump: DumpAccumulator | null,
  afterDrain: AfterDrainRegistry,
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
  schedulePostRequestWork(runDump, afterDrain, drainHost, waitUntil);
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
  const afterDrain = createAfterDrainRegistry();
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

  const submitPreHeadDisconnectPostWork = (): void => {
    if (clientDisconnectRetained) {
      submitPostRequestWrite(dump, () => ({
        status: 499,
        headers: [],
        rawCaptured: false,
        streamed: false,
        bytes: new Uint8Array(0),
        payloadBytes: 0,
        streamError: null,
      }), afterDrain, () => host.drainBackground(), waitUntil);
    } else {
      submitPostRequestDiscard(dump, afterDrain, () => host.drainBackground(), waitUntil);
    }
  };

  const services = createGatewayServices({
    auth,
    startedAt,
    runtimeLocation,
    bindings,
    dump,
    clientSignal: clientAbortController.signal,
    onClientDisconnectRetained: () => { clientDisconnectRetained = true; },
    onAfterDrain: afterDrain.register,
    ...(withUpstreamKind !== undefined ? { withUpstreamKind } : {}),
  });

  const inboundBodyAbortController = new AbortController();
  const stopInboundBody = (): void => {
    inboundBodyAbortController.abort(new DOMException('Inbound body reading stopped', 'AbortError'));
  };

  const call = host.run(options.entry, {
    'inbound.http.url': c.req.url,
    'inbound.http.method': c.req.method,
    'inbound.http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
    'inbound.http.raw': createInboundRawBodyStream(host, c.req.raw.body, inboundBodyAbortController.signal),
  }, services);

  let res: InboundHttpResponse;
  try {
    res = await call;
  } catch (error) {
    stopInboundBody();
    cleanupInboundAbort();
    host.cancel(call);
    host.close();

    // Client disconnect before response headers: terminate cleanly without
    // synthesizing a panic response or archiving a panic dump.
    if (clientAbortController.signal.aborted) {
      submitPreHeadDisconnectPostWork();
      return new Response(null, { status: 499 });
    }

    const panicRes = options.renderHostError({ kind: 'panic', error });
    const { head: panicHead, body: panicBody } = panicRes['inbound.http.response'];

    const panicHeaders = headersToPlainEntries(panicHead.headers);
    if (error instanceof UpstreamContractError && error.headers !== undefined) {
      panicHeaders.push(
        ...headersToPlainEntries(filterResponseHeaders(error.headers, { stripContentType: true })),
      );
    }
    const allowedBytes = allowsBody(panicHead.status) && panicBody !== null
      ? toOwnedBytes(panicBody)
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
    }, afterDrain, () => host.drainBackground(), waitUntil);

    return new Response(allowedBytes, {
      status: panicHead.status,
      headers: new Headers(panicHeaders),
    });
  }

  stopInboundBody();

  if (clientAbortController.signal.aborted) {
    cleanupInboundAbort();
    // Cancelling the call aborts its child signal and discards any transferred
    // resources (including an unopened byte stream) in abort-first order.
    host.cancel(call);
    host.close();
    submitPreHeadDisconnectPostWork();
    return new Response(null, { status: 499 });
  }

  const { head: rawHead, body: rawBody } = res['inbound.http.response'];
  const { head, body } = isInboundHttpGatewayErrorBody(rawBody)
    ? options.renderHostError({
      kind: 'gateway_error',
      status: rawHead.status,
      message: rawBody.message,
      headers: rawHead.headers,
    })['inbound.http.response']
    : { head: rawHead, body: rawBody };
  const { status, headers } = head;
  const wireLines = headersToPlainEntries(headers);
  const responseHeaders = new Headers(wireLines);

  if (!isStream(body)) {
    cleanupInboundAbort();
    host.cancel(call);
    host.close();

    const allowedBytes = allowsBody(status) && body !== null ? toOwnedBytes(body) : null;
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
    }, afterDrain, () => host.drainBackground(), waitUntil);
    return new Response(allowedBytes, { status, headers: responseHeaders });
  }

  if (!allowsBody(status)) {
    cleanupInboundAbort();
    // Cancelling the call aborts its child signal before discarding `body`.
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
    }), afterDrain, () => host.drainBackground(), waitUntil);
    return new Response(null, { status, headers: responseHeaders });
  }

  const reader = host.open(body);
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
      bytes: concatByteChunks(capturedChunks, totalBytes),
      payloadBytes: totalBytes,
      streamError,
    }), afterDrain, () => host.drainBackground(), waitUntil);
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
            if (item.error.kind === 'transport') {
              streamError = item.error.error.message;
              dump?.failed(item.error.error);
              streamController = null;
              teardown();
              controller.error(item.error.error);
              return;
            }
            streamError = 'Stream aborted';
            streamController = null;
            teardown();
            controller.close();
            return;
          }
          const chunk = item.value;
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
