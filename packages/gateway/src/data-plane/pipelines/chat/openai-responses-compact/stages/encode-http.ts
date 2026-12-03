import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  jsonHttpResponse,
  protocolErrorHttpResponse,
} from '../../../common/lib/encode-response.ts';
import {
  openaiResponsesCompactHttpFacts,
  type OpenAIResponsesCompactDelivery,
} from '../../common/facts.ts';
import { completeOpenAIResponsesCompaction } from '../../common/lib/compact.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const encodeOpenAIResponsesCompactHttpStage = openaiResponsesCompactHttpFacts.defineStage({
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
      return {
        ...rest,
        http: protocolErrorHttpResponse(outcome.error, back.http, 'openai', {
          signal: scope.signal,
          ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
          ...(back.selectedCandidate !== undefined ? { upstreamId: back.selectedCandidate.upstream.id } : {}),
          startedAt,
        }),
      };
    }

    if (outcome.kind !== 'result') {
      throw new Error('OpenAI Responses compact pipeline returned a non-scalar outcome');
    }

    const completed = completeOpenAIResponsesCompaction(outcome.value, delivery.createdAt);
    if (completed.status === 'failed') {
      scope.services.dump?.failed('OpenAI Responses compact response reported status=failed');
    }

    return {
      ...rest,
      http: jsonHttpResponse(completed, back.http, { startedAt }),
    };
  },
});
