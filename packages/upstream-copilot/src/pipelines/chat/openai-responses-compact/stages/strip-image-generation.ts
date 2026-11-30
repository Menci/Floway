import { copilotFactsFor } from '../../../common/facts.ts';
import { stripInputImageGeneration } from '../../common/lib/responses-strip-image-generation.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponsesCompact'>();

export const stripImageGeneration = space.defineStage({
  name: 'copilot.openaiResponsesCompact.stripImageGeneration',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiResponsesCompact'>>() },
      provides: { payload: required<UpstreamPayload<'openaiResponsesCompact'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const remainingInput = stripInputImageGeneration(facts.payload.input);
    return await scope.next(
      remainingInput === facts.payload.input ? facts : { ...facts, payload: { ...facts.payload, input: remainingInput } },
    );
  },
});
