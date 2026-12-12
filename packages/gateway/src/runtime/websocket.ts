import type { Context } from 'hono';

export interface WebSocketSocket {
  readonly readyState: number;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close?(code?: number, reason?: string): void;
}

export interface WebSocketHandlers {
  onOpen?(event: unknown, socket: WebSocketSocket): void;
  onMessage(event: { readonly data: unknown }, socket: WebSocketSocket): void;
  onClose(event: unknown, socket: WebSocketSocket): void;
  onError(event: unknown, socket: WebSocketSocket): void;
}

type WebSocketUpgradeResolver = (
  c: Context,
  events: WebSocketHandlers,
  upgradeHeaders?: ReadonlyArray<readonly [string, string]>,
) => Response | Promise<Response>;

let _resolver: WebSocketUpgradeResolver | null = null;

export const initWebSocketUpgradeResolver = (
  resolver: WebSocketUpgradeResolver | null,
): void => {
  _resolver = resolver;
};

export const webSocketUpgradeResolver = (): WebSocketUpgradeResolver | null => _resolver;
