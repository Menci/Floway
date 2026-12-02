import { gatewayOperationFacts } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import { renderProtocolError } from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const alphaSearchEncodeStage = gatewayOperationFacts<'alphaSearch'>().defineStage({
  name: 'alpha-search:encode',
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

    if (outcome.kind === 'error') {
      if (scope.signal.aborted) {
        return {
          ...rest,
          http: {
            status: 499,
            headers: [],
            body: new Uint8Array(),
            startedAt: back.http?.startedAt ?? performance.now(),
          },
        };
      }
      scope.services.dump?.error(outcome.error.source === 'upstream' ? 'upstream' : 'gateway');
      const rendered = renderProtocolError(outcome.error, back.http, 'openai');
      return {
        ...rest,
        http: {
          status: rendered.status,
          headers: rendered.headers,
          body: rendered.body,
          startedAt: back.http?.startedAt ?? performance.now(),
        },
      };
    }

    if (outcome.kind !== 'result') {
      throw new Error('Alpha Search upstream returned an unexpected streaming outcome');
    }

    return {
      ...rest,
      http: {
        status: back.http?.status ?? 200,
        headers: mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers),
        body: encodeUtf8(JSON.stringify(outcome.value)),
        startedAt: back.http?.startedAt ?? performance.now(),
      },
    };
  },
});
