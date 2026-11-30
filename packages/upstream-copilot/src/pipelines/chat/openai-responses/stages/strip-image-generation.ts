import { copilotFactsFor } from '../../../common/facts.ts';
import {
  hasInputTools,
  omitImageGeneration,
  stripInputImageGeneration,
} from '../../common/lib/responses-strip-image-generation.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamPayload } from '@floway-dev/upstream';

const stripResponsesPayload = (payload: CanonicalOpenAIResponsesPayload): CanonicalOpenAIResponsesPayload => {
  const { tools, input, ...rest } = payload;
  const remainingTools = Array.isArray(tools) ? omitImageGeneration(tools) : tools;
  const remainingInput = stripInputImageGeneration(input);

  const removeEmptyTools = Array.isArray(remainingTools) && remainingTools.length === 0;
  const updated: CanonicalOpenAIResponsesPayload = remainingTools === tools && remainingInput === input && !removeEmptyTools
    ? payload
    : {
        ...rest,
        input: remainingInput,
        ...(remainingTools === undefined || removeEmptyTools ? {} : { tools: remainingTools }),
      };

  const { tool_choice: choice, ...withoutChoice } = updated;
  const hasRemainingTools = (updated.tools?.length ?? 0) > 0 || hasInputTools(updated.input);
  if (typeof choice === 'object' && choice !== null) {
    if (choice.type === 'image_generation') {
      return hasRemainingTools ? { ...updated, tool_choice: 'none' } : withoutChoice;
    }
    if (choice.type === 'allowed_tools') {
      const kept = choice.tools.filter(tool => tool.type !== 'image_generation');
      if (kept.length !== choice.tools.length) {
        return {
          ...updated,
          tool_choice: kept.length === 0 && choice.mode === 'auto' ? 'none' : { ...choice, tools: kept },
        };
      }
    }
  }
  if (choice === 'required' && (remainingTools !== tools || remainingInput !== input) && !hasRemainingTools) {
    return withoutChoice;
  }
  return updated;
};

const space = copilotFactsFor<'openaiResponses'>();

export const stripImageGeneration = space.defineStage({
  name: 'copilot.openaiResponses.stripImageGeneration',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiResponses'>>() },
      provides: { payload: required<UpstreamPayload<'openaiResponses'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const updated = stripResponsesPayload(facts.payload);
    return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
  },
});
