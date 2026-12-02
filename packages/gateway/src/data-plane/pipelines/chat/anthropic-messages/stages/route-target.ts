import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type ChatTargetApi,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const routeAnthropicMessagesTargetStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:route-target',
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
      target: gatewayOperationFacts<'anthropicMessages'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
        provides: {
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
    openaiResponses: {
      target: chatOperationFacts<'anthropicMessages'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
    openaiChatCompletions: {
      target: chatOperationFacts<'anthropicMessages'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
    geminiGenerateContent: {
      target: chatOperationFacts<'anthropicMessages'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => {
    switch (facts.targetApi) {
    case 'anthropicMessages': {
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
    case 'openaiResponses':
      return await scope.into.openaiResponses(facts);
    case 'openaiChatCompletions':
      return await scope.into.openaiChatCompletions(facts);
    case 'geminiGenerateContent':
      return await scope.into.geminiGenerateContent(facts);
    }
  },
});
