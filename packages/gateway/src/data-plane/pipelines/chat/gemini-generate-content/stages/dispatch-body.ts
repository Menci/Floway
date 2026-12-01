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

export const geminiGenerateContentTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
]);

const translatedEdge = {
  request: {},
  response: {
    needs: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
  },
} as const;

export const dispatchGeminiGenerateContentBodyStage = chatOperationFacts<'geminiGenerateContent'>().defineStage({
  name: 'dispatch:gemini-generate-content-body',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      targetApi: optional<ChatTargetApi>(),
    },
  },
  into: {
    native: {
      request: {},
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
          usage: required<Deferred<readonly UsageEntry[]>>(),
        },
        provides: {
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
    openaiChatCompletions: translatedEdge,
    anthropicMessages: translatedEdge,
    openaiResponses: translatedEdge,
  },
  execute: async (facts, scope) => {
    const targetApi = facts.targetApi ?? geminiGenerateContentTargetPicker.pick(facts.candidate.model.endpoints);
    if (targetApi === 'geminiGenerateContent') {
      const back = await scope.into.native(facts);
      const selectedCandidate: SelectedCandidate = {
        upstream: facts.candidate.upstream,
        model: facts.candidate.model,
        targetApi: 'geminiGenerateContent',
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      };
      return {
        ...back,
        selectedCandidate,
      };
    }

    switch (targetApi) {
    case 'openaiChatCompletions':
      return await scope.into.openaiChatCompletions(facts);
    case 'anthropicMessages':
      return await scope.into.anthropicMessages(facts);
    case 'openaiResponses':
      return await scope.into.openaiResponses(facts);
    }
  },
});
