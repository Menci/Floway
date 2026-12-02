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
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const routeOpenAIResponsesTargetStage = chatOperationFacts<'openaiResponses'>().defineStage({
  name: 'openai-responses:route-target',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      targetApi: required<ChatTargetApi>(),
    },
  },
  into: {
    native: {
      target: gatewayOperationFacts<'openaiResponses'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
        provides: {
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
    openaiChatCompletions: {
      target: chatOperationFacts<'openaiResponses'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
    anthropicMessages: {
      target: chatOperationFacts<'openaiResponses'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
    geminiGenerateContent: {
      target: chatOperationFacts<'openaiResponses'>(),
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => {
    switch (facts.targetApi) {
    case 'openaiResponses': {
      const back = await scope.into.native(facts);
      return {
        ...back,
        selectedCandidate: {
          upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
          model: back.selectedCandidate?.model ?? facts.candidate.model,
          targetApi: 'openaiResponses' as const,
          ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
        },
      };
    }
    case 'openaiChatCompletions':
      return await scope.into.openaiChatCompletions(facts);
    case 'anthropicMessages':
      return await scope.into.anthropicMessages(facts);
    case 'geminiGenerateContent':
      return await scope.into.geminiGenerateContent(facts);
    }
  },
});
