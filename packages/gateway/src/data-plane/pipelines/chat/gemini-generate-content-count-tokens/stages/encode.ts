import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  jsonHttpResponse,
  protocolErrorHttpResponse,
} from '../../../common/lib/encode-response.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const encodeGeminiGenerateContentCountTokensStage = chatOperationFacts('geminiGenerateContentCountTokens').defineStage({
  name: 'encode:gemini-generate-content-count-tokens',
  through: {
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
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
        http: protocolErrorHttpResponse(outcome.error, back.http, 'gemini', {
          signal: scope.signal,
          ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
          ...(back.selectedCandidate !== undefined ? { upstreamId: back.selectedCandidate.upstream.id } : {}),
          startedAt,
        }),
      };
    }

    if (outcome.kind === 'result') {
      return {
        ...rest,
        http: jsonHttpResponse(outcome.value, back.http, { startedAt }),
      };
    }

    throw new Error('Unexpected stream outcome from geminiGenerateContentCountTokens');
  },
});
