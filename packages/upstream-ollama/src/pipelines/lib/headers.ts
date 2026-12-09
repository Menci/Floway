import type { OllamaUpstreamConfig } from '../../config.ts';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';

export const ollamaHeaders = (
  config: OllamaUpstreamConfig,
  options: { readonly json?: boolean } = {},
): HttpHeaders => [
  ...(config.apiKey !== undefined
    ? [['Authorization', secret(`Bearer ${config.apiKey}`)] as [string, ReturnType<typeof secret<string>>]]
    : []),
  ...(options.json === false ? [] : [['Content-Type', 'application/json'] as [string, string]]),
];
