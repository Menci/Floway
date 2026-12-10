import type { OllamaUpstreamConfig } from '../../config.ts';
import { secret, type HttpHeaderEntry, type HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

export const ollamaHeaders = (
  config: OllamaUpstreamConfig,
  bodyKind: HttpRequestBody['kind'] = 'json',
): HttpHeaders => {
  const headers: HttpHeaderEntry[] = [];
  if (config.apiKey !== undefined) {
    headers.push(['authorization', secret(`Bearer ${config.apiKey}`)]);
  }
  if (bodyKind === 'json') {
    headers.push(['content-type', 'application/json']);
  }
  return headers;
};
