import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { analyzeOpenAIChatCompletionsAffinity } from '../lib/affinity.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const enterOpenAIChatCompletionsBodyStage = chatOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'enter-body:openai-chat-completions',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
  },
  into: {
    body: {
      request: {
        provides: {
          payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
          targetApi: optional<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => {
    const analysis = await analyzeOpenAIChatCompletionsAffinity(facts.payload, scope.services.affinityCodec);
    const evaluation = analysis.evaluateCandidate(facts.candidate);
    const projectedPayload = evaluation.kind === 'accepted' ? evaluation.materialize() : facts.payload;
    return await scope.into.body({
      ...facts,
      payload: projectedPayload,
    });
  },
});
