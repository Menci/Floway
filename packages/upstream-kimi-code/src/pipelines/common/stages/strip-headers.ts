import { kimiCodeCommonFacts } from '../facts.ts';
import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { required, transform } from '@floway-dev/pipeline';

export const createStripHeadersStage = (name: string, keep: (headerName: string) => boolean) => kimiCodeCommonFacts.defineStage({
  name,
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => ({
      ...facts,
      'http.headers': filterHeaders(facts['http.headers'], keep),
    }),
  })),
});
