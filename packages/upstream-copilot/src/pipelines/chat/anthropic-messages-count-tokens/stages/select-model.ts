import { rawModelFor } from '../../../../catalog.ts';
import { CONTEXT_1M_BETA } from '../../../../model-selection.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { callerAnthropicBetas } from '../../common/lib/anthropic-beta.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'anthropicMessagesCountTokens'>();

export const selectModel = space.defineStage({
  name: 'copilot.anthropicMessagesCountTokens.selectModel',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
        model: required<UpstreamModelSnapshot>(),
        'http.headers': required<HttpHeaders>(),
      },
      provides: {
        'copilot.modelId': required<string>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { id } = rawModelFor(facts.model, 'anthropicMessages', {
      context1m: callerAnthropicBetas(facts['http.headers']).includes(CONTEXT_1M_BETA),
      reasoningEffort: facts.payload.output_config?.effort ?? undefined,
    });
    return await scope.next({ ...facts, 'copilot.modelId': id });
  },
});
