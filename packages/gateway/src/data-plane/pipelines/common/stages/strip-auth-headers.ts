import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { defineFacts, required } from '@floway-dev/pipeline';

const FLOWAY_AUTH_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-floway-session',
  'cookie',
]);

const { defineStage } = defineFacts<{ 'http.headers': HttpHeaders }, object>();

export const stripAuthenticationHeaders = defineStage({
  name: 'strip-authentication-headers',
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const headers = filterHeaders(facts['http.headers'], name => !FLOWAY_AUTH_HEADERS.has(name));
    return await scope.next(headers.length === facts['http.headers'].length ? facts : { ...facts, 'http.headers': headers });
  },
});
