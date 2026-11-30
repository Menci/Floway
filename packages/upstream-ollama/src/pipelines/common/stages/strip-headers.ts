import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { defineFacts, required } from '@floway-dev/pipeline';

const { defineStage } = defineFacts<{ 'http.headers': HttpHeaders }, object>();

export const createStripHeaders = (allowlist: readonly string[], name = 'ollama.strip-headers') => {
  const allowed = new Set(allowlist.map(header => header.toLowerCase()));
  return defineStage({
    name,
    through: {
      request: {
        needs: { 'http.headers': required<HttpHeaders>() },
        provides: { 'http.headers': required<HttpHeaders>() },
        consumes: [],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    async execute(facts, scope) {
      const incoming = facts['http.headers'];
      const headers = allowed.size === 0
        ? (incoming.length === 0 ? incoming : [])
        : filterHeaders(incoming, headerName => allowed.has(headerName));
      return await scope.next(headers.length === incoming.length ? facts : { ...facts, 'http.headers': headers });
    },
  });
};
