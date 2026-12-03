import { gatewayOperationFacts } from '../../../common/facts.ts';
import {
  jsonHttpResponse,
  protocolErrorHttpResponse,
} from '../../../common/lib/encode-response.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const alphaSearchEncodeStage = gatewayOperationFacts<'alphaSearch'>().defineStage({
  name: 'encode:alpha-search',
  through: {
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
      },
      consumes: ['outcome'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { outcome, ...rest } = back;
    const startedAt = back.http?.startedAt ?? performance.now();

    if (outcome.kind === 'error') {
      return {
        ...rest,
        http: protocolErrorHttpResponse(outcome.error, back.http, 'openai', {
          signal: scope.signal,
          ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
          startedAt,
        }),
      };
    }

    if (outcome.kind !== 'result') {
      throw new Error('Alpha Search upstream returned an unexpected streaming outcome');
    }

    return {
      ...rest,
      http: jsonHttpResponse(outcome.value, back.http, { startedAt }),
    };
  },
});
