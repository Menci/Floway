import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { ChatTargetApi } from '../../../common/facts.ts';
import {
  anthropicMessagesCountTokensTarget,
  disableAnthropicMessagesReasoningOnForcedToolChoice,
  normalizeAnthropicMessagesEmptyToolsToolChoice,
  stripAnthropicBillingAttribution,
} from '../../anthropic-messages/lib/request-shaping.ts';
import { prepareAnthropicMessagesWebSearchShimRequest } from '../../anthropic-messages/lib/web-search-shim.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { anthropicLocalProtocolError } from '../../common/lib/protocol-errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const prepareAnthropicMessagesCountTokensBodyStage = chatOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'anthropic-messages-count-tokens:prepare-body',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        targetApi: optional<ChatTargetApi>(),
      },
      provides: {
        payload: required<AnthropicMessagesRequestPayload>(),
        targetApi: required<ChatTargetApi>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
  },
  execute: async (facts, scope) => {
    const targetApi = facts.targetApi ?? anthropicMessagesCountTokensTarget.pick(facts.candidate.model.endpoints);
    const enabledFlags = facts.candidate.model.enabledFlags;

    let body = {
      ...facts.payload.body,
      model: facts.candidate.model.id,
    };

    if (targetApi !== 'anthropicMessages' || enabledFlags.includes('anthropic-messages-web-search-shim')) {
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(body);
      if (prepared.type === 'invalid-request') {
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: anthropicLocalProtocolError(400, 'invalid_request_error', prepared.message),
          },
        };
      }
      body = prepared.payload;
    }

    const stripped = stripAnthropicBillingAttribution(
      { body, anthropicBeta: facts.payload.anthropicBeta },
      enabledFlags,
    );
    let shaped = disableAnthropicMessagesReasoningOnForcedToolChoice(stripped.body, enabledFlags);
    shaped = normalizeAnthropicMessagesEmptyToolsToolChoice(shaped, enabledFlags);

    return await scope.next({
      ...facts,
      payload: {
        body: shaped,
        anthropicBeta: stripped.anthropicBeta,
      },
      targetApi,
    });
  },
});
