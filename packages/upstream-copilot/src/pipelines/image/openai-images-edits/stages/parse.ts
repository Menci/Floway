import { copilotFactsFor } from '../../../common/facts.ts';
import { formatOpenAIError } from '../../../common/lib/format-errors.ts';
import { ERROR_BODY_BYTES, IMAGE_RESULT_BODY_BYTES, readJsonObject } from '../../../common/lib/wire-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeOpenAIImagesEditsStream } from '@floway-dev/protocols/openai-images';
import { parseUpstreamResult, parseUpstreamStream, type UpstreamOutcome, type UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiImagesEdits'>();

export const parse = space.defineStage({
  name: 'copilot.openaiImagesEdits.parse',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiImagesEdits'>>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'openaiImagesEdits'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const requestedStream = facts.payload.parameters.stream;
    const stream = requestedStream === true || requestedStream === 'true';
    const back = await scope.next(facts);
    const { http, outcome } = back;
    if (outcome !== undefined) return { ...back, outcome };
    if (http === null) throw new Error('Copilot openaiImagesEdits has neither an HTTP response nor an outcome');
    const parsed = stream
      ? await parseUpstreamStream(http, scope, decodeOpenAIImagesEditsStream, formatOpenAIError, ERROR_BODY_BYTES)
      : await parseUpstreamResult(http, scope, readJsonObject, formatOpenAIError, {
          maxResultBodyBytes: IMAGE_RESULT_BODY_BYTES,
          maxErrorBodyBytes: ERROR_BODY_BYTES,
        });
    return { ...back, http: parsed.http, outcome: parsed.outcome };
  },
});
