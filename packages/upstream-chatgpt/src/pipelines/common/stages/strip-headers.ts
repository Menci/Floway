import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { defineFacts, required } from '@floway-dev/pipeline';

// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/requests/headers.rs#L5-L12
// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/core/src/responses_metadata.rs#L255-L270
// https://github.com/openai/codex/blob/646f7c0a91b8e327d263335da68ae8ef212895ce/codex-rs/ext/image-generation/src/backend.rs#L81-L89
const HEADERS_TO_KEEP: ReadonlySet<string> = new Set([
  'originator',
  'session-id',
  'session_id',
  'thread-id',
  'x-client-request-id',
  'x-codex-image-turn-id',
  'x-codex-turn-metadata',
  'x-codex-window-id',
]);

const { defineStage } = defineFacts<{ 'http.headers': HttpHeaders }, object>();

export const stripHeaders = defineStage({
  name: 'chatgpt.stripHeaders',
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
    const filtered = filterHeaders(incoming, name => HEADERS_TO_KEEP.has(name));
    return await scope.next(filtered.length === incoming.length ? facts : { ...facts, 'http.headers': filtered });
  },
});
