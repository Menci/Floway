import type { ModelCandidate } from '../../../../models/resolution.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { analyzeAnthropicMessagesAffinity } from '../lib/affinity.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesRequestPayload } from '@floway-dev/upstream';

export const projectAnthropicMessagesAffinityStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:project-affinity',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<AnthropicMessagesRequestPayload>(),
      },
      provides: {
        payload: required<AnthropicMessagesRequestPayload>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const affinity = await analyzeAnthropicMessagesAffinity(facts.payload.body, scope.services.affinityCodec);
    const evaluation = affinity.evaluateCandidate(facts.candidate);
    if (evaluation.kind !== 'accepted') {
      throw new Error(`Anthropic Messages affinity rejected selected candidate: ${evaluation.kind}`);
    }
    const projected = evaluation.materialize();
    return await scope.next({
      ...facts,
      payload: {
        ...facts.payload,
        body: projected,
      },
    });
  },
});
