import { copilotBaseHeaders } from '../../../auth.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { upstreamBaseFacts } from '@floway-dev/upstream';

// Copilot strips all inbound client headers and seeds the static VSCode
// identification set so later shaping stages can override or delete individual
// base headers cleanly.
export const copilotBaseHeadersStage = upstreamBaseFacts.defineStage({
  name: 'copilot:base-headers',
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
    },
  },
  execute: async (facts, scope) => await scope.next({
    ...facts,
    'http.headers': copilotBaseHeaders(),
  }),
});
