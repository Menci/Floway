import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { chatTargetPicker } from '../../common/lib/target-picker.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const openaiChatCompletionsTargetPicker = chatTargetPicker([
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
  'geminiGenerateContent',
]);

const translatedEdge = {
  request: {},
  response: {
    needs: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
  },
} as const;

export const dispatchOpenAIChatCompletionsBodyStage = chatOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'dispatch:openai-chat-completions-body',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      targetApi: optional<ChatTargetApi>(),
    },
  },
  into: {
    native: {
      request: {},
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usage: required<Deferred<readonly UsageEntry[]>>(),
        },
        provides: {
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
    anthropicMessages: translatedEdge,
    openaiResponses: translatedEdge,
    geminiGenerateContent: translatedEdge,
  },
  execute: async (facts, scope) => {
    const targetApi = facts.targetApi ?? openaiChatCompletionsTargetPicker.pick(facts.candidate.model.endpoints);
    if (targetApi === 'openaiChatCompletions') {
      const back = await scope.into.native(facts);
      const selectedCandidate: SelectedCandidate = {
        upstream: facts.candidate.upstream,
        model: facts.candidate.model,
        targetApi: 'openaiChatCompletions',
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      };
      return {
        ...back,
        selectedCandidate,
      };
    }

    switch (targetApi) {
    case 'anthropicMessages':
      return await scope.into.anthropicMessages(facts);
    case 'openaiResponses':
      return await scope.into.openaiResponses(facts);
    case 'geminiGenerateContent':
      return await scope.into.geminiGenerateContent(facts);
    }
  },
});
