import { alphaSearchSpace } from '../lib/facts.ts';
import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';

const { defineStage } = alphaSearchSpace;

// https://github.com/openai/codex/blob/2e1607ee2fa8099a233df7437adee5f16a741905/codex-rs/codex-api/src/endpoint/search.rs#L31-L47
export const filterAlphaSearchHeaders = defineStage({
  name: 'alphaSearch.filter-headers',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const filtered = filterHeaders(facts['http.headers'], name => name === 'x-codex-turn-metadata');
    return await scope.next(
      filtered.length === facts['http.headers'].length ? facts : { ...facts, 'http.headers': filtered },
    );
  },
});
