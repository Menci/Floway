import type { InputErrorDetails } from '../../../common/lib/errors.ts';
import { expandShimCompactionItems } from '../../openai-responses/lib/compaction.ts';
import { openAIResponsesLocalError } from '../../openai-responses/lib/errors.ts';
import { lowerOpenAIResponsesAgentInput } from '../../openai-responses/lib/items/agent-message-content.ts';
import { normalizeAssistantInputText } from '../../openai-responses/lib/items/normalize-assistant-content.ts';
import { lowerOpenAIResponsesStandaloneOutputInput } from '../../openai-responses/lib/items/standalone-tool-output-content.ts';
import { openaiResponsesCompactSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const prepareNativeOpenAIResponsesCompact = defineStage({
  name: 'openaiResponsesCompact.prepare-native-request',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    },
  },
  async execute(facts, scope) {
    const flags = facts.model.enabledFlags;
    const failure = (problem: InputErrorDetails) => openAIResponsesLocalError(400, problem.message, {
      ...(problem.param === undefined ? {} : { param: problem.param }),
      ...(problem.code === undefined ? {} : { code: problem.code }),
    });

    let input = normalizeAssistantInputText(facts.payload.input);
    if (flags.includes('openai-responses-agent-message-shim')) {
      const lowered = lowerOpenAIResponsesAgentInput(input);
      if ('failure' in lowered) return failure(lowered.failure);
      input = lowered.input;
    }
    if (flags.includes('openai-responses-standalone-tool-output-shim')) {
      const lowered = lowerOpenAIResponsesStandaloneOutputInput(input);
      if ('failure' in lowered) return failure(lowered.failure);
      input = lowered.input;
    }
    const payload = expandShimCompactionItems({ ...facts.payload, input });
    return await scope.next({ ...facts, payload });
  },
});
