import { copilotFactsFor } from '../../../common/facts.ts';
import { normalizedBetaHeaders } from '../lib/anthropic-beta.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamPayload } from '@floway-dev/upstream';

type AnthropicOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

export const createAnthropicNormalizeBeta = <Op extends AnthropicOp>(name: string) =>
  copilotFactsFor<Op>().defineStage({
    name,
    through: {
      request: {
        needs: {
          payload: required<UpstreamPayload<Op>>(),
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
      const headers = normalizedBetaHeaders(facts.payload, facts['http.headers']);
      return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
    },
  });
