import type { KimiCodeUpstreamConfig } from '../../config.ts';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';

// Authoritative outbound headers carrying bearer credentials and JSON framing.
// Official Kimi Code guidance specifies omitting spoofed client User-Agent
// identifiers.
// https://www.kimi.com/code/docs/en/
export const kimiCodeJsonHeaders = (config: KimiCodeUpstreamConfig): HttpHeaders => [
  ['authorization', secret(`Bearer ${config.apiKey}`)],
  ['content-type', 'application/json'],
];
