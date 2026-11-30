import { fillAzureResponsesNamespaceDescriptions } from '../../common/lib/namespace-descriptions.ts';
import { required, transform } from '@floway-dev/pipeline';
import { upstreamFactsFor, type UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'openaiResponses'>();

export const fillAzureOpenAIResponsesNamespaceDescriptions = defineStage({
  name: 'azure.openaiResponses.fill-namespace-descriptions',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiResponses'>>() },
      provides: { payload: required<UpstreamPayload<'openaiResponses'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request(facts) {
      const payload = fillAzureResponsesNamespaceDescriptions(facts.payload);
      return payload === facts.payload ? facts : { ...facts, payload };
    },
  })),
});
