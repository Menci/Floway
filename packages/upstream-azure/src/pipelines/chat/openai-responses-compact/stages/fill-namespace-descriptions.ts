import { fillAzureResponsesCompactNamespaceDescriptions } from '../../common/lib/namespace-descriptions.ts';
import { required, transform } from '@floway-dev/pipeline';
import { upstreamFactsFor, type UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'openaiResponsesCompact'>();

export const fillAzureOpenAIResponsesCompactNamespaceDescriptions = defineStage({
  name: 'azure.openaiResponsesCompact.fill-namespace-descriptions',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiResponsesCompact'>>() },
      provides: { payload: required<UpstreamPayload<'openaiResponsesCompact'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request(facts) {
      const payload = fillAzureResponsesCompactNamespaceDescriptions(facts.payload);
      return payload === facts.payload ? facts : { ...facts, payload };
    },
  })),
});
