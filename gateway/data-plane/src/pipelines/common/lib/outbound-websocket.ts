import type { WebSocketClientConnection, WebSocketDialer } from '@floway-dev/http';
import { unwrapSecret, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  OutboundWebSocketAcquireInput,
  OutboundWebSocketHandle,
  ProtocolOp,
  UpstreamSnapshot,
  UpstreamWebSocketService,
} from '@floway-dev/upstream';

interface OutboundWebSocketSlotOptions {
  readonly webSocketDialer: (upstream: UpstreamSnapshot) => WebSocketDialer;
  readonly now?: () => number;
}

export interface OutboundWebSocketDispatchTarget {
  readonly upstreamId: string;
  readonly upstreamVersion: number;
  readonly op: ProtocolOp;
}

interface ActiveSlotEntry {
  readonly upstreamId: string;
  readonly upstreamVersion: number;
  readonly op: ProtocolOp;
  readonly connectionKey: string;
  readonly generation: number;
  readonly connection: WebSocketClientConnection;
  state: object | null;
  closed: boolean;
}

const headersToWireLines = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]): [string, string] => [name, unwrapSecret(value)]);

const closeConnection = async (
  connection: WebSocketClientConnection,
  reason?: unknown,
): Promise<void> => {
  if (reason instanceof Error) {
    await connection.abort(reason);
  } else {
    await connection.close(1000, typeof reason === 'string' ? reason : '');
  }
};

// Connection-scoped slot holding at most one reusable outbound WebSocket for
// an inbound WebSocket connection. `dispatch-upstream` calls `evictMismatched`
// before switching upstream, config version, or protocol op; `detachActive`
// transfers the active socket to a retained background drain so it finishes
// independently of `closeAll` and subsequent turns.
export const createOutboundWebSocketSlot = (options: OutboundWebSocketSlotOptions) => {
  const now = options.now ?? Date.now;
  const cooldownUntilByKey = new Map<string, number>();

  let active: ActiveSlotEntry | null = null;
  let nextGeneration = 1;
  let closed = false;

  const closeEntry = async (entry: ActiveSlotEntry, reason?: unknown): Promise<void> => {
    if (entry.closed) return;
    entry.closed = true;
    if (active?.generation === entry.generation) {
      active = null;
    }
    await closeConnection(entry.connection, reason);
  };

  const dropActive = async (reason?: unknown): Promise<void> => {
    const current = active;
    if (current === null) return;
    await closeEntry(current, reason);
  };

  const makeHandle = (entry: ActiveSlotEntry, reused: boolean): OutboundWebSocketHandle => ({
    connection: entry.connection,
    reused,
    discard: async (reason?: unknown) => {
      await closeEntry(entry, reason);
    },
  });

  const service: UpstreamWebSocketService = {
    peekState: connectionKey => {
      if (
        active === null
        || active.connectionKey !== connectionKey
        || !active.connection.isOpen
        || active.state === null
      ) {
        return null;
      }
      return active.state;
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
      if (closed) return;
      cooldownUntilByKey.set(connectionKey, now() + durationMs);
    },

    acquire: async (input: OutboundWebSocketAcquireInput): Promise<OutboundWebSocketHandle> => {
      if (closed) {
        throw new Error('Inbound WebSocket connection is closed');
      }
      if (active !== null && active.connectionKey === input.connectionKey && active.connection.isOpen) {
        return makeHandle(active, true);
      }

      await dropActive('switching outbound websocket');
      if (closed) {
        throw new Error('Inbound WebSocket connection is closed');
      }

      const dialer = options.webSocketDialer(input.upstream);
      const connection = await dialer(input.url, {
        headers: headersToWireLines(input.headers),
        signal: input.signal,
      });

      if (closed) {
        await closeConnection(connection, 'inbound websocket closed during dial');
        throw new Error('Inbound WebSocket connection is closed');
      }

      await dropActive('superseded outbound websocket');

      const generation = nextGeneration++;
      const entry: ActiveSlotEntry = {
        upstreamId: input.upstream.id,
        upstreamVersion: input.upstream.version,
        op: input.op,
        connectionKey: input.connectionKey,
        generation,
        connection,
        state: null,
        closed: false,
      };
      active = entry;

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

    discardActive: async (connectionKey: string, reason?: unknown) => {
      if (active === null || active.connectionKey !== connectionKey) return;
      await dropActive(reason);
    },
  };

  const evictMismatched = async (target: OutboundWebSocketDispatchTarget): Promise<void> => {
    if (
      active !== null
      && (
        active.upstreamId !== target.upstreamId
        || active.upstreamVersion !== target.upstreamVersion
        || active.op !== target.op
      )
    ) {
      await dropActive('switching upstream');
    }
  };

  const detachActive = (): (() => Promise<void>) | null => {
    const current = active;
    if (current === null) return null;
    active = null;
    return () => closeEntry(current, 'detached outbound websocket drain finished');
  };

  const closeAll = async (): Promise<void> => {
    closed = true;
    cooldownUntilByKey.clear();
    await dropActive('inbound websocket closed');
  };

  return { service, evictMismatched, detachActive, closeAll };
};
