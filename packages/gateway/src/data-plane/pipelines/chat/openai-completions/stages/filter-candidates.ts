import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayBaseFacts } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';

export const filterOpenAICompletionsCandidatesStage = gatewayBaseFacts.defineStage({
  name: 'filter-candidates:openai-completions',
  through: {
    request: {
      needs: {
        candidates: required<readonly ModelCandidate[]>(),
      },
      provides: {
        candidates: required<readonly ModelCandidate[]>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const viable = facts.candidates.filter(candidate => candidate.model.endpoints.openaiCompletions !== undefined);
    return await scope.next({ ...facts, candidates: viable });
  },
});
