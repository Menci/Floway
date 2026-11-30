import { copilotIdentityHeaders } from '../../../auth.ts';
import { copilotCommonFacts } from '../facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';

export const setIdentityHeaders = copilotCommonFacts.defineStage({
  name: 'copilot.setIdentityHeaders',
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const headers = copilotIdentityHeaders().reduce(
      (lines, [name, value]) => setHeader(lines, name, value),
      facts['http.headers'],
    );
    return await scope.next({ ...facts, 'http.headers': headers });
  },
});
