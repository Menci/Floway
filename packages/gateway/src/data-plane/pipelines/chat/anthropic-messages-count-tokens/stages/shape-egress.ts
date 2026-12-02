import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type SelectedCandidate,
} from '../../../common/facts.ts';
import { applyRulesToUpstreamAnthropicMessages } from '../../anthropic-messages/lib/request-shaping.ts';
import { applyAnthropicMessagesRoleCompatibility } from '../../common/lib/role-compatibility.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesRequestPayload } from '@floway-dev/upstream';

export const shapeAnthropicMessagesCountTokensEgressStage = gatewayOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'anthropic-messages-count-tokens:shape-egress',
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
    response: {
      needs: {
        selectedCandidate: optional<SelectedCandidate>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        selectedCandidate: required<SelectedCandidate>(),
      },
      consumes: ['usageModelKey'],
    },
  },
  execute: async (facts, scope) => {
    const withRole = applyAnthropicMessagesRoleCompatibility(
      facts.payload.body,
      facts.candidate.model.enabledFlags,
    );
    const body = applyRulesToUpstreamAnthropicMessages(withRole, facts.candidate.rules);
    const back = await scope.next({
      ...facts,
      payload: {
        ...facts.payload,
        body,
      },
    });
    const { usageModelKey: _unusedModelKey, ...rest } = back;
    return {
      ...rest,
      selectedCandidate: {
        upstream: facts.candidate.upstream,
        model: facts.candidate.model,
        targetApi: 'anthropicMessages',
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      },
    };
  },
});
