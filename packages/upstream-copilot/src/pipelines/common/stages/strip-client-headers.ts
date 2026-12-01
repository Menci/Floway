import { copilotCommonFacts } from '../facts.ts';
import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';

export const createStripClientHeaders = (
  name: string,
  keep: (lowercaseName: string) => boolean,
) => copilotCommonFacts.defineStage({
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
    const headers = filterHeaders(facts['http.headers'], keep);
    return await scope.next({ ...facts, 'http.headers': headers });
  },
});

export const stripClientHeaders = createStripClientHeaders('copilot.stripClientHeaders', () => false);
