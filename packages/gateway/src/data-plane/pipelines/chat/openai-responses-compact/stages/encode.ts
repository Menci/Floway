import type { SelectedCandidate } from '../../../common/facts.ts';
import { errorHttpResponse, jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { recordChatError } from '../../common/lib/chat-sse.ts';
import { openaiResponsesCompactSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const encodeOpenAIResponsesCompact = defineStage({
  name: 'openaiResponsesCompact.encode',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        candidate: optional<SelectedCandidate>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
      },
      consumes: ['outcome'],
    },
  },
  async execute(facts, scope) {
    const { http, outcome, ...answer } = await scope.next(facts);
    if (outcome.kind === 'error') {
      recordChatError(scope.services, outcome, scope.signal, answer.candidate);
      return { ...answer, http: errorHttpResponse(http, outcome, scope.signal.aborted) };
    }
    if ('status' in outcome.result && outcome.result.status === 'failed') {
      scope.services.dump?.failed('compact envelope status=failed');
    }
    return { ...answer, http: jsonHttpResponse(http ?? localHttpHead(200), outcome.result) };
  },
});
