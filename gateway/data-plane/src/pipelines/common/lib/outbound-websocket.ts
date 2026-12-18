import type { WebSocketClientConnection, WebSocketDialer } from '@floway-dev/http';
import { unwrapSecret, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  OutboundWebSocketAcquireInput,
  OutboundWebSocketConnectionLocalRecord,
  OutboundWebSocketHandle,
  UpstreamSnapshot,
  UpstreamWebSocketService,
} from '@floway-dev/upstream';

export interface OutboundWebSocketSlotOptions {
  readonly webSocketDialer: (upstream: UpstreamSnapshot) => WebSocketDialer;
  readonly now?: () => number;
}

export interface OutboundWebSocketTurnView {
  readonly service: UpstreamWebSocketService;
  readonly reconcile: () => Promise<void>;
}

export interface OutboundWebSocketSlot {
  readonly createTurnView: () => OutboundWebSocketTurnView;
  readonly closeAll: () => Promise<void>;
}

interface ActiveSlotEntry {
  readonly connectionKey: string;
  readonly generation: number;
  readonly connection: WebSocketClientConnection;
  localRecord: OutboundWebSocketConnectionLocalRecord | null;
}

const headersToWireLines = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

const closeQuietly = async (
  connection: WebSocketClientConnection,
  reason?: unknown,
): Promise<void> => {
  try {
    if (reason instanceof Error) {
      await connection.abort(reason);
    } else if (typeof reason === 'string' && reason.length > 0) {
      await connection.close(1000, reason);
    } else {
      await connection.close(1000, '');
    }
  } catch {
    // Socket already closed or errored.
  }
};

// Single-slot outbound WebSocket manager scoped to one inbound WebSocket
// connection. Enforces at most one live outbound WebSocket at any time:
// switching upstream/account/config closes the previous socket before opening
// the next, failing over to an HTTP-only upstream or downgrading to HTTP closes
// any stale held socket at turn end (`reconcile`), and closing the inbound
// socket tears everything down (`closeAll`).
export const createOutboundWebSocketSlot = (
  options: OutboundWebSocketSlotOptions,
): OutboundWebSocketSlot => {
  const now = options.now ?? Date.now;
  const cooldownUntilByKey = new Map<string, number>();

  let active: ActiveSlotEntry | null = null;
  let nextGeneration = 1;
  let closed = false;

  const dropActive = async (reason?: unknown): Promise<void> => {
    const current = active;
    if (current === null) return;
    active = null;
    await closeQuietly(current.connection, reason);
  };

  const dropIfGeneration = async (generation: number, reason?: unknown): Promise<void> => {
    const current = active;
    if (current === null || current.generation !== generation) return;
    active = null;
    await closeQuietly(current.connection, reason);
  };

  const createTurnView = (): OutboundWebSocketTurnView => {
    let turnUsedGeneration: number | null = null;

    const makeHandle = (entry: ActiveSlotEntry, reused: boolean): OutboundWebSocketHandle => ({
      connection: entry.connection,
      connectionKey: entry.connectionKey,
      generation: entry.generation,
      reused,
      markTurnActive: () => {
        if (active !== null && active.generation === entry.generation) {
          turnUsedGeneration = entry.generation;
        }
      },
      discard: async (reason?: unknown) => {
        if (turnUsedGeneration === entry.generation) {
          turnUsedGeneration = null;
        }
        await dropIfGeneration(entry.generation, reason);
      },
    });

    const service: UpstreamWebSocketService = {
      peekLocalRecord: connectionKey => {
        if (
          active === null
          || active.connectionKey !== connectionKey
          || !active.connection.isOpen
          || active.localRecord === null
        ) {
          return null;
        }
        return { generation: active.generation, record: active.localRecord };
      },

      activeGeneration: connectionKey => {
        if (active === null || active.connectionKey !== connectionKey || !active.connection.isOpen) {
          return null;
        }
        return active.generation;
      },

      isHttpFallbackCoolingDown: connectionKey => {
        const until = cooldownUntilByKey.get(connectionKey);
        if (until === undefined) return false;
        if (now() >= until) {
          cooldownUntilByKey.delete(connectionKey);
          return false;
        }
        return true;
      },

      markHttpFallbackCooldown: (connectionKey, durationMs) => {
        if (closed || durationMs <= 0) return;
        cooldownUntilByKey.set(connectionKey, now() + durationMs);
      },

      acquire: async (input: OutboundWebSocketAcquireInput): Promise<OutboundWebSocketHandle> => {
        if (closed) {
          throw new Error('Inbound WebSocket connection is closed');
        }
        if (active !== null && active.connectionKey === input.connectionKey && active.connection.isOpen) {
          return makeHandle(active, true);
        }

        // Single-slot invariant: close any previous outbound socket before
        // dialing a replacement or switching upstreams.
        await dropActive('switching outbound websocket');
        if (closed) {
          throw new Error('Inbound WebSocket connection is closed');
        }

        const dialer = options.webSocketDialer(input.upstream);
        const connection = await dialer(input.url, {
          headers: headersToWireLines(input.headers),
          ...(input.subprotocols !== undefined ? { subprotocols: input.subprotocols } : {}),
          signal: input.signal,
        });

        if (closed) {
          await closeQuietly(connection, 'inbound websocket closed during dial');
          throw new Error('Inbound WebSocket connection is closed');
        }

        await dropActive('superseded outbound websocket');

        const generation = nextGeneration++;
        const entry: ActiveSlotEntry = {
          connectionKey: input.connectionKey,
          generation,
          connection,
          localRecord: null,
        };
        active = entry;

        // Release the slot automatically if the server closes the socket while idle.
        void connection.closed.then(() => {
          if (active?.generation === generation) {
            active = null;
          }
        });

        return makeHandle(entry, false);
      },

      setLocalRecord: (generation, record) => {
        if (active === null || active.generation !== generation) return;
        active.localRecord = record;
      },

      clearLocalRecord: connectionKey => {
        if (active === null || active.connectionKey !== connectionKey) return;
        active.localRecord = null;
      },

      discardActive: async (connectionKey?: string, reason?: unknown) => {
        if (active === null) return;
        if (connectionKey !== undefined && active.connectionKey !== connectionKey) return;
        if (turnUsedGeneration === active.generation) {
          turnUsedGeneration = null;
        }
        await dropActive(reason);
      },
    };

    const reconcile = async (): Promise<void> => {
      if (active === null) return;
      if (turnUsedGeneration !== active.generation) {
        await dropActive('turn completed without using held outbound websocket');
      }
    };

    return { service, reconcile };
  };

  const closeAll = async (): Promise<void> => {
    closed = true;
    cooldownUntilByKey.clear();
    await dropActive('inbound websocket closed');
  };

  return { createTurnView, closeAll };
};
