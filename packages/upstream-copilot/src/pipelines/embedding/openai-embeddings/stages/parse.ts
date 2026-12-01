import { copilotFactsFor } from '../../../common/facts.ts';
import { formatOpenAIError } from '../../../common/lib/format-errors.ts';
import { ERROR_BODY_BYTES, readJsonObject, RESULT_BODY_BYTES } from '../../../common/lib/wire-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { parseUpstreamResult, type UpstreamOutcome } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiEmbeddings'>();

export const parse = space.defineStage({
  name: 'copilot.openaiEmbeddings.parse',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'openaiEmbeddings'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const back = await scope.next(facts);
    const { http, outcome } = back;
    if (outcome !== undefined) return { ...back, outcome };
    if (http === null) throw new Error('Copilot openaiEmbeddings has neither an HTTP response nor an outcome');
    const parsed = await parseUpstreamResult(http, scope, readJsonObject, formatOpenAIError, {
      maxResultBodyBytes: RESULT_BODY_BYTES,
      maxErrorBodyBytes: ERROR_BODY_BYTES,
    });
    return { ...back, http: parsed.http, outcome: parsed.outcome };
  },
});
