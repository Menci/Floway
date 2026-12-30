import {
  createAfterDrainRegistry,
  createAsyncMessageQueue,
  createGatewayServices,
  createOutboundWebSocketSlot,
  toOwnedBytes,
  type DataPlaneWithUpstreamKind,
  type ExecuteWebSocketTurn,
  type GatewayWebSocketServices,
  type InboundWebSocketRequest,
  type InboundWebSocketResponse,
  type ReauthenticateResult,
  type WebSocketTurnHandle,
} from '../pipelines/common/index.ts';
import { stripFlowayAuthHeaders, webHeaderPairs } from './http.ts';
import { createOnDemandDialFactory } from '@floway-dev/gateway-dial';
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
import { toWebSocketMessage, type WebSocketMessage } from '@floway-dev/http';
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

const finalizeTurnDump = async (
  dump: DumpAccumulator | null,
  status: number | undefined,
): Promise<void> => {
  if (dump === null) return;
  try {
    if (status !== undefined) {
      await dump.writeCaptured({
        status,
        headers: [],
        rawCaptured: false,
        streamed: true,
        bytes: new Uint8Array(),
        payloadBytes: dump.sentPayloadBytes,
        streamError: null,
      });
    } else {
      await dump.discard();
    }
  } catch (error) {
    console.error(
      status !== undefined ? '[dump] archive write failed:' : '[dump] staged discard failed:',
      error,
    );
  }
};

// Protocol-agnostic WebSocket host: one upgrade maps to one connection-level
// `host.run(...)` returning handshake headers and the outbound message stream
// on `inbound.ws.response`; `openTurn` gives each turn its own `HostScope`
// to isolate per-turn cancellation and retained background drains.
export const servePipelineWebSocket = async (
  c: AuthedContext,
  options: {
    readonly entry: CompiledPipeline<
      InboundWebSocketRequest,
      InboundWebSocketResponse,
      GatewayWebSocketServices
    >;
    readonly withUpstreamKind?: DataPlaneWithUpstreamKind;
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

  // Share the proxy catalog and outbound WebSocket slot across turns; build
  // other turn services fresh in `openTurn` to observe updated configuration.
  // Rebuilding the dial factory on fresh dials keeps `proxyFallbackList`
  // aligned with reloaded upstream snapshots while reusing the proxy catalog.
  const connectionProxyCatalog = createOnDemandDialFactory({
    repo: bindings.repo,
    runtimeLocation,
  }).sharedProxyCatalog;
  const connectionOutboundWebSocket = createOutboundWebSocketSlot({
    webSocketDialer: upstream => createOnDemandDialFactory({
      repo: bindings.repo,
      runtimeLocation,
      sharedProxyCatalog: connectionProxyCatalog,
    }).webSocketDialer(upstream),
  });

  // Connection-scoped lifecycle promise registered once while the 101 fetch
  // handler is active so Cloudflare Workers waitUntil survives after upgrade.
  let sessionClosedResolve!: () => void;
  const sessionClosed = new Promise<void>(resolve => { sessionClosedResolve = resolve; });
  const pendingTurnFinishes = new Set<Promise<void>>();
  const activeTurnDrains = new Set<Promise<void>>();
  const afterDrain = createAfterDrainRegistry();

  const host = createHostScope({
    signal: connectionAbortController.signal,
    waitUntil: () => {},
  });

  const rootWaitUntil = backgroundSchedulerFromContext(c);
  rootWaitUntil((async () => {
    await sessionClosed;
    await host.drainBackground();
    while (pendingTurnFinishes.size > 0) {
      await Promise.allSettled([...pendingTurnFinishes]);
    }
    await afterDrain.runAll();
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
    // Abort the connection signal BEFORE closing the outbound WebSocket slot so
    // any retained turn synchronously detaches its active outbound socket first.
    connectionAbortController.abort();
    void connectionOutboundWebSocket.closeAll();
    if (resolveSocketReady !== null) {
      const resolve = resolveSocketReady;
      resolveSocketReady = null;
      resolve(null);
    }
  };

  const withUpstreamKind = options.withUpstreamKind === undefined
    ? undefined
    : <T>(kind: string, fn: () => Promise<T>) => options.withUpstreamKind!(kind, bindings, fn);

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
    fileStore: bindings.fileStore,
    onAfterDrain: afterDrain.register,
    openTurn: ({
      auth,
      startedAt,
      fileStore,
      gracefulInterrupt,
    }): WebSocketTurnHandle => {
      const dump = auth.apiKey.dumpRetentionSeconds === null
        ? null
        : new DumpAccumulator(
            auth.apiKey,
            {
              method: 'WS',
              path: upgradePath,
              headers: rawUpgradeHeaders,
            },
            startedAt,
            {
              repo: bindings.repo,
              dumpStore: bindings.dumpStore,
              dumpBroker: bindings.dumpBroker,
            },
          );

      const turnAbortController = new AbortController();
      let clientDisconnectRetained = false;
      const onConnectionAbort = (): void => {
        turnAbortController.abort(connectionAbortController.signal.reason);
      };
      if (connectionAbortController.signal.aborted) {
        onConnectionAbort();
      } else {
        connectionAbortController.signal.addEventListener('abort', onConnectionAbort, { once: true });
      }

      const turnHost = createHostScope({
        signal: turnAbortController.signal,
        waitUntil: () => {},
      });
      const turnAfterDrain = createAfterDrainRegistry();

      const services = createGatewayServices({
        auth,
        startedAt,
        runtimeLocation,
        bindings: { ...bindings, fileStore },
        dump,
        sharedProxyCatalog: connectionProxyCatalog,
        outboundWebSocket: connectionOutboundWebSocket,
        clientSignal: turnAbortController.signal,
        onClientDisconnectRetained: () => {
          clientDisconnectRetained = true;
          return connectionOutboundWebSocket.detachActive() ?? undefined;
        },
        onAfterDrain: turnAfterDrain.register,
        gracefulInterrupt,
        ...(withUpstreamKind !== undefined ? { withUpstreamKind } : {}),
      });

      const execute: ExecuteWebSocketTurn = async (pipeline, request, handlers) => {
        const call = turnHost.run(pipeline, request, services);
        let reader: StreamReader<unknown, unknown> | null = null;
        try {
          const res = await call;
          if (!res.response.ok) {
            handlers.onError(res.response.error);
            return;
          }
          const openedReader = turnHost.open(res.response.value.body);
          reader = openedReader;
          await handlers.onStream(openedReader, {
            abort: () => {
              turnAbortController.abort(new Error('WebSocket turn interrupted'));
            },
            get retained() { return clientDisconnectRetained; },
          });
        } finally {
          turnHost.cancel(call);
          reader?.discard();
          turnHost.close();
        }
      };

      const finish: WebSocketTurnHandle['finish'] = finishOptions => {
        connectionAbortController.signal.removeEventListener('abort', onConnectionAbort);
        turnHost.close();
        const drainPromise = turnHost.drainBackground().finally(() => {
          activeTurnDrains.delete(drainPromise);
        });
        activeTurnDrains.add(drainPromise);
        const task = (async () => {
          await drainPromise;
          try {
            await finalizeTurnDump(
              dump,
              finishOptions?.dumpStatus ?? (clientDisconnectRetained ? 499 : undefined),
            );
          } finally {
            await turnAfterDrain.runAll();
          }
          if (finishOptions?.onAllTurnsDrained !== undefined) {
            while (activeTurnDrains.size > 0) {
              await Promise.allSettled([...activeTurnDrains]);
            }
            await finishOptions.onAllTurnsDrained();
          }
        })();
        const entry = task
          .catch(error => {
            console.error('[ws-pipeline] turn finish failed:', error);
          })
          .finally(() => {
            pendingTurnFinishes.delete(entry);
          });
        pendingTurnFinishes.add(entry);
      };

      return { services, execute, finish };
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
      inboundChannel.push(toWebSocketMessage(event.data));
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
