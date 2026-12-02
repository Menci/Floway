import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type SelectedCandidate,
} from '../../../common/facts.ts';
import { applyAnthropicMessagesRoleCompatibility } from '../../common/lib/role-compatibility.ts';
import { applyRulesToUpstreamAnthropicMessages } from '../lib/request-shaping.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesRequestPayload } from '@floway-dev/upstream';

export const shapeAnthropicMessagesEgressRequestStage = gatewayOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:shape-egress-request',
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
      },
      provides: {
        selectedCandidate: required<SelectedCandidate>(),
      },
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
    return {
      ...back,
      selectedCandidate: {
        upstream: facts.candidate.upstream,
        model: facts.candidate.model,
        targetApi: 'anthropicMessages',
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      },
    };
  },
});
