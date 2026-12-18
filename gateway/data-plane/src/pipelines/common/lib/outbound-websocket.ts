import type { WebSocketClientConnection, WebSocketDialer } from '@floway-dev/http';
import { unwrapSecret, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  OutboundWebSocketAcquireInput,
  OutboundWebSocketHandle,
  UpstreamSnapshot,
  UpstreamWebSocketService,
} from '@floway-dev/upstream';

export interface OutboundWebSocketSlotOptions {
  readonly webSocketDialer: (upstream: UpstreamSnapshot) => WebSocketDialer;
  readonly now?: () => number;
}

export interface OutboundWebSocketDispatchTarget {
  readonly upstreamId: string;
  readonly upstreamVersion: number;
  readonly op: string;
}

export interface OutboundWebSocketDispatchControl {
  /**
   * Close any held outbound WebSocket whose target differs from the upstream
   * dispatch about to run (different upstream, reloaded upstream version, or
   * different protocol operation).
   */
  readonly prepareForDispatch: (target: OutboundWebSocketDispatchTarget) => Promise<void>;
}

export interface OutboundWebSocketSlot {
  readonly service: UpstreamWebSocketService;
  readonly dispatch: OutboundWebSocketDispatchControl;
  readonly closeAll: () => Promise<void>;
}

interface ActiveSlotEntry {
  readonly upstreamId: string;
  readonly upstreamVersion: number;
  readonly op: string | null;
  readonly connectionKey: string;
  readonly generation: number;
  readonly connection: WebSocketClientConnection;
  state: unknown;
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
// switching upstream, reloading upstream config, or switching protocol op
// closes any previous socket at `dispatch-upstream` before entering the next
// black-box upstream, and closing the inbound socket tears everything down
// (`closeAll`).
export const createOutboundWebSocketSlot = (
  options: OutboundWebSocketSlotOptions,
): OutboundWebSocketSlot => {
  const now = options.now ?? Date.now;
  const cooldownUntilByKey = new Map<string, number>();

  let active: ActiveSlotEntry | null = null;
  let currentDispatchOp: string | null = null;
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

  const makeHandle = (entry: ActiveSlotEntry, reused: boolean): OutboundWebSocketHandle => ({
    connection: entry.connection,
    connectionKey: entry.connectionKey,
    generation: entry.generation,
    reused,
    discard: async (reason?: unknown) => {
      await dropIfGeneration(entry.generation, reason);
    },
  });

  const service: UpstreamWebSocketService = {
    peekState: connectionKey => {
      if (
        active === null
        || active.connectionKey !== connectionKey
        || !active.connection.isOpen
        || active.state === undefined
        || active.state === null
      ) {
        return null;
      }
      return { generation: active.generation, state: active.state };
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
      // dialing a replacement or switching scope keys.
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
        upstreamId: input.upstream.id,
        upstreamVersion: input.upstream.version,
        op: currentDispatchOp,
        connectionKey: input.connectionKey,
        generation,
        connection,
        state: null,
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

    setState: (generation, state) => {
      if (active === null || active.generation !== generation) return;
      active.state = state;
    },

    clearState: connectionKey => {
      if (active === null || active.connectionKey !== connectionKey) return;
      active.state = null;
    },

    discardActive: async (connectionKey?: string, reason?: unknown) => {
      if (active === null) return;
      if (connectionKey !== undefined && active.connectionKey !== connectionKey) return;
      await dropActive(reason);
    },
  };

  const dispatch: OutboundWebSocketDispatchControl = {
    prepareForDispatch: async target => {
      currentDispatchOp = target.op;
      if (
        active !== null
        && (
          active.upstreamId !== target.upstreamId
          || active.upstreamVersion !== target.upstreamVersion
          || (active.op !== null && active.op !== target.op)
        )
      ) {
        await dropActive('switching upstream');
      }
    },
  };

  const closeAll = async (): Promise<void> => {
    closed = true;
    cooldownUntilByKey.clear();
    await dropActive('inbound websocket closed');
  };

  return { service, dispatch, closeAll };
};
