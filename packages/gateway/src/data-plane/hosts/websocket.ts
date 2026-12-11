import { stripFlowayAuthHeaders, webHeaderPairs } from './http.ts';
import { DumpAccumulator } from '../../dump/accumulator.ts';
import {
  apiKeyFromContext,
  resolveAuthenticatedApiKey,
  type AuthedContext,
} from '../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { gatewayRuntimeBindingsFromContext } from '../../runtime/bindings.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import {
  webSocketUpgradeResolver,
  type WebSocketHandlers,
  type WebSocketSocket,
} from '../../runtime/websocket.ts';
import {
  createAsyncMessageQueue,
  createGatewayServices,
  wsBinaryMessage,
  wsTextMessage,
  type GatewayAuth,
  type GatewayWebSocketServices,
  type InboundWebSocketRequest,
  type InboundWebSocketResponse,
  type WebSocketMessage,
} from '../pipelines/common/index.ts';
import {
  createHostScope,
  createStream,
  headersFromWebHeaders,
  headersToPlainEntries,
  ok,
  type CompiledPipeline,
  type Result,
  type StreamReader,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';

interface WorkerWebSocket extends WebSocket {
  accept(): void;
}

declare const WebSocketPair: {
  new(): {
    0: WorkerWebSocket;
    1: WorkerWebSocket;
  };
};

const rawDataToWebSocketMessage = (data: unknown): WebSocketMessage => {
  if (typeof data === 'string') return wsTextMessage(data);
  if (data instanceof ArrayBuffer) return wsBinaryMessage(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return wsBinaryMessage(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  throw new TypeError(`Unsupported WebSocket message data: ${typeof data}`);
};

const toOwnedUint8Array = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

// Protocol-agnostic WebSocket host: one upgrade maps to one `host.run(...)`
// call returning handshake headers and the outbound message stream on
// `inbound.ws.response`.
export const servePipelineWebSocket = async (
  c: AuthedContext,
  options: {
    readonly entry: CompiledPipeline<
      InboundWebSocketRequest,
      InboundWebSocketResponse,
      GatewayWebSocketServices
    >;
  },
): Promise<Response> => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
    return Response.json({ error: 'Expected Upgrade: websocket' }, { status: 426 });
  }

  const authenticatedRawKey = apiKeyFromContext(c).key;
  const bindings = gatewayRuntimeBindingsFromContext(c);
  const runtimeLocation = getRuntimeLocation(c.req.raw);
  const rawUpgradeHeaders = webHeaderPairs(c.req.raw.headers);
  const inboundHeaders = stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers));
  const upgradeUrl = c.req.url;
  const upgradePath = c.req.path;

  // Connection-scoped BackgroundScheduler registered once while the 101 fetch
  // handler is active so Cloudflare Workers waitUntil survives after upgrade.
  const pendingWork = new Set<Promise<unknown>>();
  let sessionClosedResolve!: () => void;
  const sessionClosed = new Promise<void>(resolve => { sessionClosedResolve = resolve; });
  const sessionScheduler: BackgroundScheduler = promise => {
    const tracked: Promise<unknown> = Promise.resolve(promise)
      .catch(error => console.error('[ws-background]', error))
      .finally(() => { pendingWork.delete(tracked); });
    pendingWork.add(tracked);
  };
  const rootWaitUntil = backgroundSchedulerFromContext(c);
  rootWaitUntil((async () => {
    await sessionClosed;
    while (pendingWork.size > 0) {
      await Promise.allSettled([...pendingWork]);
    }
  })());

  const connectionAbortController = new AbortController();
  const inboundChannel = createAsyncMessageQueue<WebSocketMessage>();
  let closed = false;
  let activeSocket: WebSocketSocket | null = null;
  let resolveSocketReady: ((socket: WebSocketSocket | null) => void) | null = null;
  const socketReady = new Promise<WebSocketSocket | null>(resolve => {
    resolveSocketReady = resolve;
  });

  const currentSocket = (): WebSocketSocket | null => activeSocket;

  const bindSocket = (socket: WebSocketSocket): void => {
    if (activeSocket !== null) return;
    activeSocket = socket;
    if (resolveSocketReady !== null) {
      const resolve = resolveSocketReady;
      resolveSocketReady = null;
      resolve(socket);
    }
  };

  const closeConnection = (): void => {
    if (closed) return;
    closed = true;
    inboundChannel.close();
    connectionAbortController.abort();
    if (resolveSocketReady !== null) {
      const resolve = resolveSocketReady;
      resolveSocketReady = null;
      resolve(null);
    }
  };

  const wsServices: GatewayWebSocketServices = {
    reauthenticate: async (): Promise<GatewayAuth | null> => {
      const resolved = await resolveAuthenticatedApiKey(bindings.repo, authenticatedRawKey);
      if (resolved === null) return null;
      return {
        user: resolved.user,
        apiKey: resolved.apiKey,
        upstreamIds: resolved.apiKey.upstreamIds,
        randomizeUpstreams: resolved.apiKey.randomizeUpstreams,
      };
    },
    createTurnServices: ({ auth, requestBytes, startedAt }) => {
      const dump = auth.apiKey.dumpRetentionSeconds === null
        ? null
        : new DumpAccumulator(
            auth.apiKey,
            {
              method: 'WS',
              path: upgradePath,
              headers: rawUpgradeHeaders,
              bodyByteLength: requestBytes.byteLength,
              streamError: null,
            },
            requestBytes,
            startedAt,
            sessionScheduler,
            {
              repo: bindings.repo,
              dumpStore: bindings.dumpStore,
              dumpBroker: bindings.dumpBroker,
            },
          );
      return createGatewayServices({
        auth,
        startedAt,
        runtimeLocation,
        bindings,
        dump,
      });
    },
  };

  const host = createHostScope({
    signal: connectionAbortController.signal,
    waitUntil: sessionScheduler,
  });

  const inboundStream = createStream<Result<WebSocketMessage, never>>(host, producer =>
    (async function* () {
      while (!producer.signal.aborted) {
        const step = await inboundChannel.shift();
        if (step.done || producer.signal.aborted) return;
        yield ok(step.value);
      }
    })());

  const wsCall = host.run(
    options.entry,
    {
      'inbound.http.url': upgradeUrl,
      'inbound.http.headers': inboundHeaders,
      'inbound.ws.messages': inboundStream,
    },
    wsServices,
  );

  let wsResponse: InboundWebSocketResponse;
  try {
    wsResponse = await wsCall;
  } catch (error) {
    closeConnection();
    host.cancel(wsCall);
    host.close();
    sessionClosedResolve();
    throw error;
  }

  const { headers: upgradeHeaders, messages: outboundMessages } = wsResponse['inbound.ws.response'];
  const plainUpgradeHeaders = headersToPlainEntries(upgradeHeaders);
  for (const [name, value] of plainUpgradeHeaders) {
    c.header(name, value);
  }

  const outboundPump = (async () => {
    let outReader: StreamReader<WebSocketMessage, never> | null = null;
    try {
      outReader = host.open(outboundMessages);

      for await (const item of outReader) {
        if (closed || !item.ok) break;
        const socket = activeSocket ?? await socketReady;
        if (closed || socket?.readyState !== 1) {
          closeConnection();
          break;
        }
        try {
          socket.send(
            item.value.kind === 'text'
              ? item.value.text
              : toOwnedUint8Array(item.value.bytes),
          );
        } catch {
          closeConnection();
          break;
        }
      }
    } catch (error) {
      if (!closed && !connectionAbortController.signal.aborted) {
        console.error('[ws-pipeline]', error);
        currentSocket()?.close?.(1011, 'Internal server error');
      }
    } finally {
      closeConnection();
      host.cancel(wsCall);
      outReader?.discard();
      host.close();
      sessionClosedResolve();
    }
  })();
  sessionScheduler(outboundPump);

  const events: WebSocketHandlers = {
    onOpen: (_event, socket) => {
      bindSocket(socket);
    },
    onMessage: (event, socket) => {
      bindSocket(socket);
      if (closed) return;
      inboundChannel.push(rawDataToWebSocketMessage(event.data));
    },
    onClose: () => {
      closeConnection();
    },
    onError: () => {
      closeConnection();
    },
  };

  const upgradeResolver = webSocketUpgradeResolver();
  if (upgradeResolver !== null) {
    try {
      return await upgradeResolver(c, events);
    } catch (error) {
      closeConnection();
      throw error;
    }
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  bindSocket(server);

  server.addEventListener('close', event => events.onClose(event, server));
  server.addEventListener('error', event => events.onError(event, server));
  server.addEventListener('message', event => events.onMessage(event, server));

  return new Response(null, {
    status: 101,
    ...(plainUpgradeHeaders.length > 0
      ? { headers: new Headers(plainUpgradeHeaders) }
      : {}),
    webSocket: client,
  } as ResponseInit & { readonly webSocket: WebSocket });
};
