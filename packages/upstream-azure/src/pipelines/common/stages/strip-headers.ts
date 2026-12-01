import type { HttpHeaders } from '@floway-dev/http';
import { defineFacts, required, transform } from '@floway-dev/pipeline';
import type { UpstreamServices } from '@floway-dev/upstream';

const { defineStage } = defineFacts<{ 'http.headers': HttpHeaders }, object, UpstreamServices>();

export const stripAzureHeaders = defineStage({
  name: 'azure.strip-headers',
  through: {
    request: {
      needs: { 'http.headers': required<HttpHeaders>() },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => ({ ...facts, 'http.headers': [] }),
  })),
});
