import type { OllamaUpstreamConfig } from '../../config.ts';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';

// Apply provider credentials and Content-Type after protocol-owned headers
// (`anthropic-beta`) so caller-supplied values can never shadow auth or framing.
export const ollamaHeaders = (
  config: OllamaUpstreamConfig,
  options: {
    readonly anthropicBeta?: readonly string[];
    readonly json?: boolean;
  } = {},
): HttpHeaders => [
  ...(options.anthropicBeta !== undefined && options.anthropicBeta.length > 0
    ? [['anthropic-beta', options.anthropicBeta.join(',')] as [string, string]]
    : []),
  ...(config.apiKey !== undefined
    ? [['Authorization', secret(`Bearer ${config.apiKey}`)] as [string, ReturnType<typeof secret<string>>]]
    : []),
  ...(options.json === false ? [] : [['Content-Type', 'application/json'] as [string, string]]),
];
