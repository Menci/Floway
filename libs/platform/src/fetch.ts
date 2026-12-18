import type { Fetcher, HttpContentDecoders, WebSocketUpgradeFetcher } from '@floway-dev/http';

export type { HttpContentDecoders } from '@floway-dev/http';

export interface InitFetchOptions {
  /** Runtime fetch supporting `Upgrade: websocket` returning `response.webSocket` (e.g. Cloudflare Workers). */
  readonly webSocketFetch?: WebSocketUpgradeFetcher | undefined;
}

let implementation: Fetcher | null = null;
let contentDecoders: HttpContentDecoders = new Map();
let webSocketFetcher: WebSocketUpgradeFetcher | undefined;

// Runtime fetch decodes its own responses. Socket HTTP needs the runtime's
// additional codecs explicitly because Web DecompressionStream is less capable.
export const initFetch = (
  fetcher: Fetcher,
  decoders: HttpContentDecoders = new Map(),
  options?: InitFetchOptions,
): void => {
  implementation = fetcher;
  contentDecoders = decoders;
  webSocketFetcher = options?.webSocketFetch;
};

export const getFetch = (): Fetcher => {
  if (implementation === null) throw new Error('Fetch not initialized — call initFetch() first');
  return implementation;
};

export const getWebSocketFetch = (): WebSocketUpgradeFetcher | undefined => {
  if (implementation === null) throw new Error('Fetch not initialized — call initFetch() first');
  return webSocketFetcher;
};

export const getHttpContentDecoders = (): HttpContentDecoders => {
  if (implementation === null) throw new Error('Fetch not initialized — call initFetch() first');
  return contentDecoders;
};
