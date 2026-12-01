import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';

export const openaiImagesGenerationsFilterCandidatesStage = gatewayOperationFacts<'openaiImagesGenerations'>().defineStage({
  name: 'openai-images-generations:filter-candidates',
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
  execute: async (facts, scope) => await scope.next({
    ...facts,
    candidates: facts.candidates.filter(candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined),
  }),
});
