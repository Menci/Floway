import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { analyzeAnthropicMessagesAffinity } from '../lib/affinity.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const enterAnthropicMessagesBodyStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:enter-body',
  request: {
    needs: {
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
    },
  },
  into: {
    body: {
      target: chatOperationFacts<'anthropicMessages'>(),
      request: {
        provides: {
          payload: required<AnthropicMessagesRequestPayload>(),
          targetApi: optional<ChatTargetApi>(),
        },
      },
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
    const affinity = await analyzeAnthropicMessagesAffinity(facts.payload.body, scope.services.affinityCodec);
    const evaluation = affinity.evaluateCandidate(facts.candidate);
    if (evaluation.kind !== 'accepted') {
      throw new Error(`Anthropic Messages affinity rejected selected candidate: ${evaluation.kind}`);
    }
    return await scope.into.body({
      ...facts,
      payload: {
        ...facts.payload,
        body: evaluation.materialize(),
      },
    });
  },
});
