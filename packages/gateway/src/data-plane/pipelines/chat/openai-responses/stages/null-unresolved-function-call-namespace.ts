import { chatFactsFor } from '../../common/facts.ts';
import { openAIResponsesUnresolvedNamespaces } from '../lib/items/unresolved-namespace.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { ChatTargetApi, UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const nullOpenAIResponsesUnresolvedFunctionCallNamespace = defineStage({
  name: 'openaiResponses.null-unresolved-function-call-namespace',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
        target: required<ChatTargetApi>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    if (
      facts.target !== 'openaiResponses'
      || !facts.model.enabledFlags.includes('openai-responses-null-unresolved-function-call-namespace')
    ) {
      return await scope.next(facts);
    }
    const input = openAIResponsesUnresolvedNamespaces(facts.payload);
    if (input === facts.payload.input) return await scope.next(facts);
    return await scope.next({ ...facts, payload: { ...facts.payload, input } });
  },
});
