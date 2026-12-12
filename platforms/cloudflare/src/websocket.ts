import type { initWebSocketUpgradeResolver } from '@floway-dev/gateway-runtime';

export const upgradeCloudflareWebSocket: NonNullable<Parameters<typeof initWebSocketUpgradeResolver>[0]> = (
  _c,
  events,
  upgradeHeaders,
) => {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  events.onOpen?.(new Event('open'), server);

  server.addEventListener('close', event => events.onClose(event, server));
  server.addEventListener('error', event => events.onError(event, server));
  server.addEventListener('message', event => events.onMessage(event, server));

  return new Response(null, {
    status: 101,
    ...(upgradeHeaders?.length
      ? { headers: new Headers(upgradeHeaders.map(([name, value]) => [name, value])) }
      : {}),
    webSocket: client,
  });
};
