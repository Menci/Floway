import { copilotFactsFor } from '../../../common/facts.ts';
import { formatOpenAIError } from '../../../common/lib/format-errors.ts';
import { ERROR_BODY_BYTES, IMAGE_RESULT_BODY_BYTES, readJsonObject } from '../../../common/lib/wire-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeOpenAIImagesGenerationsStream } from '@floway-dev/protocols/openai-images';
import { parseUpstreamResult, parseUpstreamStream, type UpstreamOutcome, type UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiImagesGenerations'>();

export const parse = space.defineStage({
  name: 'copilot.openaiImagesGenerations.parse',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiImagesGenerations'>>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'openaiImagesGenerations'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const stream = facts.payload.stream === true;
    const back = await scope.next(facts);
    const { http, outcome } = back;
    if (outcome !== undefined) return { ...back, outcome };
    if (http === null) throw new Error('Copilot openaiImagesGenerations has neither an HTTP response nor an outcome');
    const parsed = stream
      ? await parseUpstreamStream(http, scope, decodeOpenAIImagesGenerationsStream, formatOpenAIError, ERROR_BODY_BYTES)
      : await parseUpstreamResult(http, scope, readJsonObject, formatOpenAIError, {
          maxResultBodyBytes: IMAGE_RESULT_BODY_BYTES,
          maxErrorBodyBytes: ERROR_BODY_BYTES,
        });
    return { ...back, http: parsed.http, outcome: parsed.outcome };
  },
});
