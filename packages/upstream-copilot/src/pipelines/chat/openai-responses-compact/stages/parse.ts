import { assembleCompactionResponse, retainCompactionMessages } from '../../../../compaction.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { formatOpenAIError } from '../../../common/lib/format-errors.ts';
import { ERROR_BODY_BYTES, RESULT_BODY_BYTES } from '../../../common/lib/wire-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeOpenAIResponsesCompactionResult, isOpenAIResponsesCompactionItem } from '@floway-dev/protocols/openai-responses';
import { parseJsonBody, parseUpstreamResult, type UpstreamOutcome, type UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponsesCompact'>();

export const parse = space.defineStage({
  name: 'copilot.openaiResponsesCompact.parse',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiResponsesCompact'>>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const retained = retainCompactionMessages(facts.payload.input);
    const back = await scope.next(facts);
    const { http, outcome } = back;
    if (outcome !== undefined) return { ...back, outcome };
    if (http === null) throw new Error('Copilot openaiResponsesCompact has neither an HTTP response nor an outcome');
    const parsed = await parseUpstreamResult(http, scope, bytes => {
      const json = parseJsonBody(bytes);
      if (!json.ok) return json;
      const decoded = decodeOpenAIResponsesCompactionResult(json.value);
      if (!decoded.ok) return decoded;
      if (!decoded.value.output.some(isOpenAIResponsesCompactionItem)) {
        return { ok: false, error: new Error("Copilot's compaction trigger turn returned no compaction output item") };
      }
      return { ok: true, value: assembleCompactionResponse(retained, decoded.value) };
    }, formatOpenAIError, {
      maxResultBodyBytes: RESULT_BODY_BYTES,
      maxErrorBodyBytes: ERROR_BODY_BYTES,
    });
    return { ...back, http: parsed.http, outcome: parsed.outcome };
  },
});
