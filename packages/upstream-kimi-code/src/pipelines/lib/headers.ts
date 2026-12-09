import type { KimiCodeUpstreamConfig } from '../../config.ts';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';

// Apply provider credentials and Content-Type after protocol-owned headers
// (`anthropic-beta`) so caller-supplied values can never shadow auth or framing.
// Official Kimi Code docs prohibit spoofing client User-Agent identifiers.
// https://www.kimi.com/code/docs/en/
export const kimiCodeJsonHeaders = (
  config: KimiCodeUpstreamConfig,
  anthropicBeta?: readonly string[],
): HttpHeaders => [
  ...(anthropicBeta !== undefined && anthropicBeta.length > 0
    ? [['anthropic-beta', anthropicBeta.join(',')] as [string, string]]
    : []),
  ['authorization', secret(`Bearer ${config.apiKey}`)],
  ['content-type', 'application/json'],
];
