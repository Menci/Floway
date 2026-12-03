import type { ModelCandidate } from '../../../../models/resolution.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { expandShimCompactionItems } from '../../common/lib/compact.ts';
import { openaiResponsesInputProtocolError } from '../../common/lib/protocol-errors.ts';
import { materializeOpenAIResponsesAffinityForCandidate } from '../../openai-responses/lib/affinity.ts';
import {
  lowerOpenAIResponsesAgentMessages,
  lowerOpenAIResponsesStandaloneToolOutputs,
  normalizeAssistantInputText,
} from '../../openai-responses/lib/items.ts';
import { openaiResponsesTarget } from '../../openai-responses/lib/request-shaping.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const projectOpenAIResponsesCompactAffinityStage = chatOperationFacts('openaiResponsesCompact').defineStage({
  name: 'openai-responses-compact:project-affinity',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    },
  },
  execute: async (facts, scope) => {
    const projected = await materializeOpenAIResponsesAffinityForCandidate(
      facts.payload as CanonicalOpenAIResponsesPayload,
      facts.candidate,
      scope.services.affinityCodec,
    );
    const targetApi = openaiResponsesTarget.pick(facts.candidate.model.endpoints);
    const enabledFlags = facts.candidate.model.enabledFlags;

    let payload: CanonicalOpenAIResponsesPayload = {
      ...projected,
      model: facts.candidate.model.id,
      input: normalizeAssistantInputText(projected.input),
    };
    if (targetApi !== 'openaiResponses' || enabledFlags.includes('openai-responses-agent-message-shim')) {
      const lowered = lowerOpenAIResponsesAgentMessages(payload.input);
      if (!lowered.ok) {
        return {
          http: null,
          outcome: { kind: 'error', error: openaiResponsesInputProtocolError(lowered.error) },
        };
      }
      payload = { ...payload, input: lowered.input };
    }
    if (targetApi !== 'openaiResponses' || enabledFlags.includes('openai-responses-standalone-tool-output-shim')) {
      const lowered = lowerOpenAIResponsesStandaloneToolOutputs(payload.input);
      if (!lowered.ok) {
        return {
          http: null,
          outcome: { kind: 'error', error: openaiResponsesInputProtocolError(lowered.error) },
        };
      }
      payload = { ...payload, input: lowered.input };
    }
    payload = expandShimCompactionItems(payload);

    return await scope.next({
      ...facts,
      payload,
    });
  },
});
