import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { analyzeGeminiGenerateContentAffinity } from '../../gemini-generate-content/lib/affinity.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const enterGeminiGenerateContentCountTokensBodyStage = chatOperationFacts<'geminiGenerateContentCountTokens'>().defineStage({
  name: 'enter-body:gemini-generate-content-count-tokens',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
    },
  },
  into: {
    body: {
      request: {
        provides: {
          payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
          targetApi: optional<ChatTargetApi>(),
        },
      },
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
    const analysis = await analyzeGeminiGenerateContentAffinity(facts.payload, scope.services.affinityCodec);
    const evaluation = analysis.evaluateCandidate(facts.candidate);
    const projectedPayload = evaluation.kind === 'accepted' ? evaluation.materialize() : facts.payload;
    return await scope.into.body({
      ...facts,
      payload: projectedPayload,
    });
  },
});
