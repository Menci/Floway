import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { ChatTargetApi } from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { expandShimCompactionItems } from '../../common/lib/compact.ts';
import { openaiResponsesInputProtocolError } from '../../common/lib/protocol-errors.ts';
import {
  lowerOpenAIResponsesAgentMessages,
  lowerOpenAIResponsesStandaloneToolOutputs,
  normalizeAssistantInputText,
} from '../lib/items.ts';
import { openaiResponsesTarget } from '../lib/request-shaping.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const shapeOpenAIResponsesBodyRequestStage = chatOperationFacts('openaiResponses').defineStage({
  name: 'openai-responses:shape-body-request',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        targetApi: optional<ChatTargetApi>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        targetApi: required<ChatTargetApi>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    },
  },
  execute: async (facts, scope) => {
    const targetApi = facts.targetApi ?? openaiResponsesTarget.pick(facts.candidate.model.endpoints);
    const enabledFlags = facts.candidate.model.enabledFlags;

    let payload: CanonicalOpenAIResponsesPayload = {
      ...facts.payload,
      model: facts.candidate.model.id,
      stream: true,
      input: normalizeAssistantInputText(facts.payload.input),
    };

    // Lower `agent_message` items to framed user messages when translating or
    // when the upstream enables `openai-responses-agent-message-shim`.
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

    // Lower `function_call_output` items without `call_id` to `<external_{name}>`
    // user messages when translating or when the shim flag is enabled.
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

    // Expand Floway-owned base64url compaction containers before any downstream
    // stage or translation sees them.
    payload = expandShimCompactionItems(payload);

    return await scope.next({
      ...facts,
      payload,
      targetApi,
    });
  },
});
