import {
  createAsyncMessageQueue,
  createGatewayServices,
  createOutboundWebSocketSlot,
  toOwnedBytes,
  wsBinaryMessage,
  wsTextMessage,
  type GatewayWebSocketServices,
  type InboundWebSocketRequest,
  type InboundWebSocketResponse,
  type ReauthenticateResult,
  type WebSocketMessage,
} from '../pipelines/common/index.ts';
import { stripFlowayAuthHeaders, webHeaderPairs } from './http.ts';
import { createOnDemandFetcherFactory } from '@floway-dev/gateway-dial';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import {
  apiKeyFromContext,
  backgroundSchedulerFromContext,
  gatewayRuntimeBindingsFromContext,
  getRuntimeLocation,
  resolveAuthenticatedApiKey,
  webSocketUpgradeResolver,
  type AuthedContext,
  type WebSocketHandlers,
  type WebSocketSocket,
} from '@floway-dev/gateway-runtime';
import { createLocalWebSearchService } from '@floway-dev/gateway-web-search';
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

const rawDataToWebSocketMessage = (data: unknown): WebSocketMessage => {
  if (typeof data === 'string') return wsTextMessage(data);
  if (data instanceof ArrayBuffer) return wsBinaryMessage(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return wsBinaryMessage(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  throw new TypeError(`Unsupported WebSocket message data: ${typeof data}`);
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

  const upgradeResolver = webSocketUpgradeResolver();
  if (upgradeResolver === null) {
    throw new Error('WebSocket upgrade resolver not initialized');
  }

  const authenticatedRawKey = apiKeyFromContext(c).key;
  const bindings = gatewayRuntimeBindingsFromContext(c);
  const runtimeLocation = getRuntimeLocation(c.req.raw);
  const rawUpgradeHeaders = webHeaderPairs(c.req.raw.headers);
  const inboundHeaders = stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers));
  const upgradeUrl = c.req.url;
  const upgradePath = c.req.path;

  const connectionAbortController = new AbortController();
  const inboundChannel = createAsyncMessageQueue<WebSocketMessage>();
  let closed = false;
  let serverCloseCode = 1000;
  let serverCloseReason: string | undefined;
  let activeSocket: WebSocketSocket | null = null;
  let resolveSocketReady: ((socket: WebSocketSocket | null) => void) | null = null;
  const socketReady = new Promise<WebSocketSocket | null>(resolve => {
    resolveSocketReady = resolve;
  });

  // Cache stateless/memoized connection-scoped helpers across turns on the
  // same WebSocket connection so proxy catalog, outbound WebSocket slot, and
  // web-search backend lookups are shared rather than repeated on every turn.
  const connectionDialFactory = createOnDemandFetcherFactory({
    repo: bindings.repo,
    runtimeLocation,
  });
  const connectionProxyCatalog = connectionDialFactory.sharedProxyCatalog;
  const connectionOutboundWebSocket = createOutboundWebSocketSlot({
    webSocketDialer: upstream => connectionDialFactory.webSocketDialer(upstream),
  });
  const connectionLocalWebSearch = createLocalWebSearchService({ repo: bindings.repo });
  let pendingTurnReconcile: (() => Promise<void>) | null = null;

  // Connection-scoped lifecycle promise registered once while the 101 fetch
  // handler is active so Cloudflare Workers waitUntil survives after upgrade.
  let sessionClosedResolve!: () => void;
  const sessionClosed = new Promise<void>(resolve => { sessionClosedResolve = resolve; });
  let dumpWritesTail: Promise<void> = Promise.resolve();

  const host = createHostScope({
    signal: connectionAbortController.signal,
    waitUntil: () => {},
  });

  const rootWaitUntil = backgroundSchedulerFromContext(c);
  rootWaitUntil((async () => {
    await sessionClosed;
    await host.drainBackground();
    await dumpWritesTail;
  })());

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
    pendingTurnReconcile = null;
    void connectionOutboundWebSocket.closeAll();
    if (resolveSocketReady !== null) {
      const resolve = resolveSocketReady;
      resolveSocketReady = null;
      resolve(null);
    }
  };

  const wsServices: GatewayWebSocketServices = {
    reauthenticate: async (): Promise<ReauthenticateResult> => {
      const resolved = await resolveAuthenticatedApiKey(bindings.repo, authenticatedRawKey);
      if (!resolved.ok) return resolved;
      return {
        ok: true,
        auth: {
          user: resolved.user,
          apiKey: resolved.apiKey,
          upstreamIds: resolved.apiKey.upstreamIds,
          clientSettings: resolved.clientSettings,
        },
      };
    },
    createTurnServices: ({ auth, requestBytes, startedAt, gracefulInterrupt }) => {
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
            {
              repo: bindings.repo,
              dumpStore: bindings.dumpStore,
              dumpBroker: bindings.dumpBroker,
            },
          );
      const turnOutboundWs = connectionOutboundWebSocket.createTurnView();
      pendingTurnReconcile = turnOutboundWs.reconcile;
      return createGatewayServices({
        auth,
        startedAt,
        runtimeLocation,
        bindings,
        dump,
        sharedProxyCatalog: connectionProxyCatalog,
        ws: turnOutboundWs.service,
        ...(gracefulInterrupt !== undefined ? { gracefulInterrupt } : {}),
        localWebSearch: connectionLocalWebSearch,
      });
    },
    finishTurn: async ({ dispatchedUpstream }) => {
      const reconcile = pendingTurnReconcile;
      pendingTurnReconcile = null;
      if (dispatchedUpstream && reconcile !== null) {
        await reconcile();
      }
    },
    persistTurnDump: (dump, status, headers = []) => {
      const task = (async () => {
        await host.drainBackground();
        await dump.writeCaptured({
          status,
          headers,
          rawCaptured: false,
          streamed: true,
          bytes: new Uint8Array(),
          payloadBytes: dump.sentPayloadBytes,
          streamError: null,
        });
      })().catch(error => {
        console.error('[dump] archive write failed:', error);
      });
      dumpWritesTail = dumpWritesTail.then(() => task);
    },
  };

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

  const outboundPump = (async () => {
    let outReader: StreamReader<WebSocketMessage, never> | null = null;
    try {
      outReader = host.open(outboundMessages);

      for await (const item of outReader) {
        if (closed) break;
        const socket = activeSocket ?? await socketReady;
        if (closed || socket?.readyState !== 1) {
          closeConnection();
          break;
        }
        try {
          socket.send(
            item.value.kind === 'text'
              ? item.value.text
              : toOwnedBytes(item.value.bytes),
          );
        } catch {
          closeConnection();
          break;
        }
      }

      if (!closed) {
        serverCloseCode = 1000;
        serverCloseReason = undefined;
        currentSocket()?.close?.(1000);
      }
    } catch (error) {
      if (!closed && !connectionAbortController.signal.aborted) {
        console.error('[ws-pipeline]', error);
        serverCloseCode = 1011;
        serverCloseReason = 'Internal server error';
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
  void outboundPump;

  const events: WebSocketHandlers = {
    onOpen: (_event, socket) => {
      bindSocket(socket);
      if (closed) {
        socket.close?.(serverCloseCode, serverCloseReason);
      }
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

  try {
    return await upgradeResolver(c, events, plainUpgradeHeaders);
  } catch (error) {
    closeConnection();
    throw error;
  }
};
