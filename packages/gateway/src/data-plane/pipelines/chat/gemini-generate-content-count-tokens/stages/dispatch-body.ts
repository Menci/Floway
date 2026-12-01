import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { chatTargetPicker } from '../../common/lib/target-picker.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const geminiGenerateContentCountTokensTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'anthropicMessages',
]);

export const dispatchGeminiGenerateContentCountTokensBodyStage = chatOperationFacts<'geminiGenerateContentCountTokens'>().defineStage({
  name: 'dispatch:gemini-generate-content-count-tokens-body',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
      targetApi: optional<ChatTargetApi>(),
    },
  },
  into: {
    native: {
      request: {},
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
        },
        provides: {
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
    anthropicMessages: {
      request: {},
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
      },
    },
  },
  execute: async (facts, scope) => {
    const targetApi = facts.targetApi ?? geminiGenerateContentCountTokensTargetPicker.pick(facts.candidate.model.endpoints);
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

    if (targetApi === 'anthropicMessages') {
      return await scope.into.anthropicMessages(facts);
    }

    throw new Error(`Unexpected countTokens targetApi '${targetApi}'`);
  },
});
