import {
  createAsyncMessageQueue,
  createGatewayServices,
  createOutboundWebSocketSlot,
  toOwnedBytes,
  webSocketMessageText,
  type BeginWebSocketJsonTurnResult,
  type DataPlaneWithUpstreamKind,
  type ExecuteWebSocketTurn,
  type GatewayWebSocketServices,
  type InboundWebSocketRequest,
  type InboundWebSocketResponse,
  type ReauthenticateResult,
} from '../pipelines/common/index.ts';
import { stripFlowayAuthHeaders, webHeaderPairs } from './http.ts';
import {
  ConnectionInboundPackPool,
  createInboundJsonSpillParser,
  INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES,
  InboundJsonOffloadSession,
  isInboundJsonOffloadEnabled,
  WEBSOCKET_INBOUND_JSON_PACK_STAGE_GRACE_MS,
} from './lib/inbound-json-offload.ts';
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
import { JsonStreamParseError } from '@floway-dev/json';
import { parseJSONWithRawNumbers } from '@floway-dev/json-shared';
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

const MESSAGE_UTF8_CHUNK_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();

const webSocketMessageUtf8ReachesThreshold = (
  message: WebSocketMessage,
  thresholdBytes: number,
): boolean => {
  if (message.kind === 'binary') return message.bytes.byteLength >= thresholdBytes;
  const text = message.text;
  if (text.length >= thresholdBytes) return true;
  if (text.length * 3 < thresholdBytes) return false;

  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes >= thresholdBytes) return true;
  }
  return false;
};

// Yields UTF-8 chunks of a WebSocket message without allocating a full-message
// `Uint8Array`. Text encoding copies each chunk out of its reused scratch buffer
// so consumers that retain chunks (such as inline dump buffers) never observe
// aliasing; binary messages yield zero-copy `subarray` views of `message.bytes`.
function* webSocketMessageUtf8Chunks(
  message: WebSocketMessage,
  chunkBytes: number = MESSAGE_UTF8_CHUNK_BYTES,
): Generator<Uint8Array, void, void> {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 4) {
    throw new RangeError(`chunkBytes must be a safe integer >= 4 (got ${chunkBytes})`);
  }
  if (message.kind === 'binary') {
    const bytes = message.bytes;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      yield bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkBytes));
    }
    return;
  }

  const text = message.text;
  if (text.length === 0) return;

  const scratch = new Uint8Array(Math.min(chunkBytes, text.length * 3));
  let offset = 0;
  while (offset < text.length) {
    let sliceEnd = Math.min(text.length, offset + scratch.byteLength);
    if (sliceEnd < text.length) {
      const lastUnit = text.charCodeAt(sliceEnd - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) sliceEnd -= 1;
    }
    const slice = offset === 0 && sliceEnd === text.length ? text : text.slice(offset, sliceEnd);
    const { read, written } = textEncoder.encodeInto(slice, scratch);
    offset += read;
    yield scratch.slice(0, written);
  }
}

export {
  webSocketMessageUtf8Chunks as webSocketMessageUtf8ChunksForTesting,
  webSocketMessageUtf8ReachesThreshold as webSocketMessageUtf8ReachesThresholdForTesting,
};

// Protocol-agnostic WebSocket host: one upgrade maps to one connection-level
// `host.run(...)` returning handshake headers and the outbound message stream
// on `inbound.ws.response`; `executeTurn` gives each turn its own `HostScope`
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

  // Only the proxy catalog, outbound WebSocket slot, and retained inbound-pack
  // pool span turns so turn-scoped services observe updated configuration.
  // Rebuilding the on-demand dial factory on fresh dials keeps
  // `proxyFallbackList` aligned with reloaded upstream snapshots while reusing
  // the connection's proxy catalog.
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
  const connectionPackPool = new ConnectionInboundPackPool(bindings.fileStore);

  // Connection-scoped lifecycle promise registered once while the 101 fetch
  // handler is active so Cloudflare Workers waitUntil survives after upgrade.
  let sessionClosedResolve!: () => void;
  const sessionClosed = new Promise<void>(resolve => { sessionClosedResolve = resolve; });
  const pendingTurnFinishes = new Set<Promise<void>>();
  const activeTurnDrains = new Set<Promise<void>>();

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
    await connectionPackPool.discardAll();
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
    beginJsonTurn: async ({
      auth,
      message,
      spillSchema,
      startedAt,
      gracefulInterrupt,
    }): Promise<BeginWebSocketJsonTurnResult> => {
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

      const shouldOffload = spillSchema !== undefined
        && webSocketMessageUtf8ReachesThreshold(message, INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES)
        && await isInboundJsonOffloadEnabled(bindings.repo);

      let offload: InboundJsonOffloadSession | null = null;
      let parser: ReturnType<typeof createInboundJsonSpillParser> | null = null;
      const requestDump = dump?.beginRequestBody('application/json') ?? null;
      let requestDumpFinished = false;
      let parsedValue: unknown;

      const abortTurnResources = async (reason: unknown): Promise<void> => {
        if (parser !== null) await parser.abort(reason);
        if (offload !== null) await offload.discard(reason);
        if (requestDump !== null && !requestDumpFinished) {
          requestDumpFinished = true;
          await requestDump.fail(reason, reason instanceof Error ? reason.message : String(reason));
        }
        await dump?.discard().catch(discardErr => {
          console.error('[dump] staged discard failed:', discardErr);
        });
      };

      try {
        if (shouldOffload) {
          offload = new InboundJsonOffloadSession(
            auth.apiKey.id,
            bindings.repo,
            bindings.fileStore,
            WEBSOCKET_INBOUND_JSON_PACK_STAGE_GRACE_MS,
          );
          parser = createInboundJsonSpillParser({
            session: offload,
            spillSchema,
            auth,
            signal: connectionAbortController.signal,
          });
          let totalBytes = 0;
          for (const chunk of webSocketMessageUtf8Chunks(message)) {
            await parser.feed(chunk);
            await requestDump?.write(chunk);
            totalBytes += chunk.byteLength;
          }
          // Finish dump upload before finalizing the offload parser so dump
          // compression buffers are released first.
          if (requestDump !== null) {
            requestDumpFinished = true;
            await requestDump.finish(totalBytes);
          }
          parsedValue = await parser.finish();
          if (await offload.commit()) {
            connectionPackPool.register(offload);
          }
        } else {
          try {
            parsedValue = parseJSONWithRawNumbers(webSocketMessageText(message));
          } catch (cause) {
            await abortTurnResources(cause);
            return { ok: false, cause };
          }
          if (requestDump !== null) {
            let totalBytes = 0;
            for (const chunk of webSocketMessageUtf8Chunks(message)) {
              await requestDump.write(chunk);
              totalBytes += chunk.byteLength;
            }
            requestDumpFinished = true;
            await requestDump.finish(totalBytes);
          }
        }
      } catch (error) {
        await abortTurnResources(error);
        if (error instanceof JsonStreamParseError) {
          return { ok: false, cause: error };
        }
        throw error;
      }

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

      const services = createGatewayServices({
        auth,
        startedAt,
        runtimeLocation,
        bindings: { ...bindings, fileStore: connectionPackPool.fileStore },
        dump,
        sharedProxyCatalog: connectionProxyCatalog,
        outboundWebSocket: connectionOutboundWebSocket,
        clientSignal: turnAbortController.signal,
        onClientDisconnectRetained: () => {
          clientDisconnectRetained = true;
          return connectionOutboundWebSocket.detachActive() ?? undefined;
        },
        gracefulInterrupt,
        ...(withUpstreamKind !== undefined ? { withUpstreamKind } : {}),
      });

      const executeTurn: ExecuteWebSocketTurn = async (pipeline, request, handlers) => {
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

      const finish = ({
        dumpStatus,
        collectRetainedBlobKeys,
      }: {
        readonly dumpStatus?: number;
        readonly collectRetainedBlobKeys: () => ReadonlySet<string>;
      }): void => {
        connectionAbortController.signal.removeEventListener('abort', onConnectionAbort);
        turnHost.close();
        const toDiscard = connectionPackPool.size === 0
          ? []
          : connectionPackPool.retireUnreferencedPackIds(collectRetainedBlobKeys());
        const drainPromise = turnHost.drainBackground().finally(() => {
          activeTurnDrains.delete(drainPromise);
        });
        activeTurnDrains.add(drainPromise);
        const task = (async () => {
          await drainPromise;
          if (dump !== null) {
            const effectiveDumpStatus = dumpStatus ?? (clientDisconnectRetained ? 499 : undefined);
            try {
              if (effectiveDumpStatus !== undefined) {
                await dump.writeCaptured({
                  status: effectiveDumpStatus,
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
                effectiveDumpStatus !== undefined ? '[dump] archive write failed:' : '[dump] staged discard failed:',
                error,
              );
            }
          }
          if (toDiscard.length > 0) {
            while (activeTurnDrains.size > 0) {
              await Promise.allSettled([...activeTurnDrains]);
            }
            await connectionPackPool.discardPacks(toDiscard);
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

      const hasExpiredBlobs = (collectBlobKeys: () => ReadonlySet<string>): boolean =>
        connectionPackPool.size > 0 && connectionPackPool.hasExpiredPack(collectBlobKeys());

      return { ok: true, value: parsedValue, services, executeTurn, hasExpiredBlobs, finish };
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
