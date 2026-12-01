import { filterHeaders, type HttpHeaders } from '@floway-dev/http';
import { defineFacts, required, transform } from '@floway-dev/pipeline';
import type { UpstreamServices } from '@floway-dev/upstream';

const { defineStage } = defineFacts<{ 'http.headers': HttpHeaders }, object, UpstreamServices>();

// Azure AI Foundry's Anthropic surface accepts forwarded `anthropic-beta`
// headers while rejecting arbitrary client credentials and version headers.
// https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-models-claude
export const filterAzureAnthropicHeaders = defineStage({
  name: 'azure.filter-anthropic-headers',
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => ({
      ...facts,
      'http.headers': filterHeaders(facts['http.headers'], name => name === 'anthropic-beta'),
    }),
  })),
});
