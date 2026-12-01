import { chatFactsFor } from '../../common/facts.ts';
import { rewriteOpenAIResponsesRoles } from '../lib/items/roles.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const applyOpenAIResponsesRoleCompatibility = defineStage({
  name: 'openaiResponses.rewrite-roles',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const input = rewriteOpenAIResponsesRoles(facts.payload.input, facts.model.enabledFlags);
    if (input === facts.payload.input) return await scope.next(facts);
    return await scope.next({ ...facts, payload: { ...facts.payload, input } });
  },
});
