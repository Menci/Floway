import type { ModelCandidate } from '../../../../models/resolution.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { analyzeOpenAIResponsesAffinity } from '../lib/affinity.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const projectOpenAIResponsesAffinityStage = chatOperationFacts<'openaiResponses'>().defineStage({
  name: 'openai-responses:project-affinity',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const affinity = await analyzeOpenAIResponsesAffinity(facts.payload, scope.services.affinityCodec);
    const evaluation = affinity.evaluateCandidate(facts.candidate);
    if (evaluation.kind !== 'accepted') {
      throw new Error('Affinity payload requested for a candidate rejected by affinity analysis');
    }
    return await scope.next({
      ...facts,
      payload: evaluation.materialize(),
    });
  },
});
