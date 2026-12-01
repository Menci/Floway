import { rawModelFor } from '../../../catalog.ts';
import { copilotCommonFacts } from '../facts.ts';
import { required } from '@floway-dev/pipeline';
import type { ModelEndpointKey } from '@floway-dev/protocols/common';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

export const createSelectStaticModel = (endpoint: ModelEndpointKey) => copilotCommonFacts.defineStage({
  name: `copilot.${endpoint}.selectModel`,
  through: {
    request: {
      needs: { model: required<UpstreamModelSnapshot>() },
      provides: { 'copilot.modelId': required<string>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { id } = rawModelFor(facts.model, endpoint);
    return await scope.next({ ...facts, 'copilot.modelId': id });
  },
});
