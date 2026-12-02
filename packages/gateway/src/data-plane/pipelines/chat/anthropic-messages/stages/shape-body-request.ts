import type { ModelCandidate } from '../../../../models/resolution.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import {
  disableAnthropicMessagesReasoningOnForcedToolChoice,
  normalizeAnthropicMessagesEmptyToolsToolChoice,
  stripAnthropicBillingAttribution,
} from '../lib/request-shaping.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesRequestPayload } from '@floway-dev/upstream';

export const shapeAnthropicMessagesBodyRequestStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:shape-body-request',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<AnthropicMessagesRequestPayload>(),
      },
      provides: {
        payload: required<AnthropicMessagesRequestPayload>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const enabledFlags = facts.candidate.model.enabledFlags;
    const stripped = stripAnthropicBillingAttribution(facts.payload, enabledFlags);
    let body = disableAnthropicMessagesReasoningOnForcedToolChoice(stripped.body, enabledFlags);
    body = normalizeAnthropicMessagesEmptyToolsToolChoice(body, enabledFlags);

    return await scope.next({
      ...facts,
      payload: {
        body,
        anthropicBeta: stripped.anthropicBeta,
      },
    });
  },
});
