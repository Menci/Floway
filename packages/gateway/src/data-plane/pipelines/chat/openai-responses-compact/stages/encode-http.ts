import type { SelectedCandidate } from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import { renderProtocolError } from '../../../common/lib/errors.ts';
import { mergeForwardedHttpHeaders } from '../../../common/lib/headers.ts';
import { chatOperationFacts, type OpenAIResponsesCompactDelivery } from '../../common/facts.ts';
import { completeOpenAIResponsesCompaction } from '../../openai-responses/lib/compact-shim.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const encodeOpenAIResponsesCompactHttpStage = chatOperationFacts<
  'openaiResponsesCompact',
  OpenAIResponsesCompactDelivery
>().defineStage({
  name: 'openai-responses-compact:encode-http',
  through: {
    request: {
      needs: {
        delivery: required<OpenAIResponsesCompactDelivery>(),
      },
      consumes: ['delivery'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
      },
      consumes: ['outcome'],
    },
  },
  execute: async (facts, scope) => {
    const { delivery, ...forward } = facts;
    const back = await scope.next(forward);
    const { outcome, ...rest } = back;
    const startedAt = back.http?.startedAt ?? performance.now();

    if (outcome.kind === 'error') {
      if (scope.signal.aborted) {
        return {
          ...rest,
          http: {
            status: 499,
            headers: [],
            body: new Uint8Array(0),
            startedAt,
          },
        };
      }
      scope.services.dump?.error(
        outcome.error.source === 'upstream' ? 'upstream' : 'gateway',
        outcome.error.source === 'upstream' ? back.selectedCandidate?.upstream.id : undefined,
      );
      const rendered = renderProtocolError(outcome.error, back.http, 'openai');
      return {
        ...rest,
        http: {
          status: rendered.status,
          headers: rendered.headers,
          body: rendered.body,
          startedAt,
        },
      };
    }

    if (outcome.kind !== 'result') {
      throw new Error('OpenAI Responses compact pipeline returned a non-scalar outcome');
    }

    const completed = completeOpenAIResponsesCompaction(outcome.value, delivery.createdAt);
    if (completed.status === 'failed') {
      scope.services.dump?.failed('OpenAI Responses compact response reported status=failed');
    }

    const headers = mergeForwardedHttpHeaders([['content-type', 'application/json']], back.http?.headers);
    return {
      ...rest,
      http: {
        status: back.http?.status ?? 200,
        headers,
        body: encodeUtf8(JSON.stringify(completed)),
        startedAt,
      },
    };
  },
});
