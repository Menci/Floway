import {
  defineStep,
  deleteHeader,
  required,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';

// Projects protocol-level `anthropicBeta` flags onto the outbound
// `anthropic-beta` header so upstream request builders share one uniform port
// signature across all ops.
export const attachAnthropicBetaHeaderStage = defineStep({
  name: 'upstream:attach-anthropic-beta-header',
  request: {
    needs: {
      anthropicBeta: required<readonly string[]>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  execute: async (req, scope) => await scope.next({
    ...req,
    'outbound.http.headers': req.anthropicBeta.length > 0
      ? setHeader(req['outbound.http.headers'], 'anthropic-beta', req.anthropicBeta.join(','))
      : deleteHeader(req['outbound.http.headers'], 'anthropic-beta'),
  }),
});
