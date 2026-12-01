import { copilotFactsFor } from '../../../common/facts.ts';
import { formatOpenAIError } from '../../../common/lib/format-errors.ts';
import { ERROR_BODY_BYTES } from '../../../common/lib/wire-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import { parseUpstreamStream, type UpstreamOutcome } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponses'>();

export const parse = space.defineStage({
  name: 'copilot.openaiResponses.parse',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'openaiResponses'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const back = await scope.next(facts);
    const { http, outcome } = back;
    if (outcome !== undefined) return { ...back, outcome };
    if (http === null) throw new Error('Copilot openaiResponses has neither an HTTP response nor an outcome');
    const parsed = await parseUpstreamStream(http, scope, decodeOpenAIResponsesStream, formatOpenAIError, ERROR_BODY_BYTES);
    return { ...back, http: parsed.http, outcome: parsed.outcome };
  },
});
