import { gatewayBaseFacts } from '../facts.ts';
import { filterHeaders } from '@floway-dev/http';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';

const GATEWAY_AUTH_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-floway-session',
]);

// Strips Floway authentication credentials once at unified HTTP/WebSocket
// ingress before dispatching to handler pipelines and providers.
export const stripAuthHeadersStage = gatewayBaseFacts.defineStage({
  name: 'strip-auth-headers',
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
    },
  },
  execute: async (facts, scope) => await scope.next({
    ...facts,
    'http.headers': filterHeaders(
      facts['http.headers'],
      name => !GATEWAY_AUTH_HEADERS.has(name.toLowerCase()),
    ),
  }),
});
