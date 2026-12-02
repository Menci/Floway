import type { OllamaUpstreamConfig } from '../../../config.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { secret } from '@floway-dev/pipeline';

export const ollamaRequestHeaders = (config: OllamaUpstreamConfig, contentType: string): HttpHeaders => [
  ...(config.apiKey === undefined ? [] : [['Authorization', secret(`Bearer ${config.apiKey}`)] as const]),
  ['Content-Type', contentType],
];
