import type { HttpHeaders } from '@floway-dev/pipeline';

export const JSON_HEADERS: HttpHeaders = [['content-type', 'application/json']];

export const anthropicHeaders = (anthropicBeta: readonly string[]): HttpHeaders =>
  anthropicBeta.length > 0
    ? [['content-type', 'application/json'], ['anthropic-beta', anthropicBeta.join(',')]]
    : JSON_HEADERS;
