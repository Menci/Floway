import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type ChatTargetApi,
  type GatewayAuth,
  type SelectedCandidate,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const routeAnthropicMessagesCountTokensTargetStage = chatOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'anthropic-messages-count-tokens:route-target',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
      targetApi: required<ChatTargetApi>(),
    },
  },
  into: {
    native: {
      target: gatewayOperationFacts<'anthropicMessagesCountTokens'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
        provides: {
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
    geminiGenerateContent: {
      target: chatOperationFacts<'anthropicMessagesCountTokens'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
      },
    },
  },
  execute: async (facts, scope) => {
    if (facts.targetApi === 'anthropicMessages') {
      const back = await scope.into.native(facts);
      return {
        ...back,
        selectedCandidate: {
          upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
          model: back.selectedCandidate?.model ?? facts.candidate.model,
          targetApi: 'anthropicMessages' as const,
          ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
        },
      };
    }
    if (facts.targetApi === 'geminiGenerateContent') {
      return await scope.into.geminiGenerateContent(facts);
    }
    throw new Error(`anthropicMessagesCountTokens cannot dispatch to targetApi '${facts.targetApi}'`);
  },
});
