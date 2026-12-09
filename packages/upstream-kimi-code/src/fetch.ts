import type { KimiCodeUpstreamConfig } from './config.ts';
import type { Fetcher, FetchInit } from '@floway-dev/http';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';
import { joinBaseAndPath } from '@floway-dev/upstream';

// Coding subscription keys use the regional coding service, independently of
// Moonshot Open Platform keys and billing.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
const BASE_URLS = {
  china: 'https://api.kimi.com/coding/v1',
  overseas: 'https://api.kimi.ai/coding/v1',
} as const;

export const kimiCodeUrl = (config: KimiCodeUpstreamConfig, path: string): string =>
  joinBaseAndPath(BASE_URLS[config.region], path);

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

export const kimiCodeFetch = async (
  config: KimiCodeUpstreamConfig,
  path: string,
  init: FetchInit,
  fetcher: Fetcher,
): Promise<Response> => {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${config.apiKey}`);
  if (init.body) headers.set('content-type', 'application/json');
  return await fetcher(kimiCodeUrl(config, path), { ...init, headers });
};

export const readKimiCodeJson = async (response: Response, path: string): Promise<unknown> => {
  const text = await response.text();
  if (!response.ok) throw new Error(`Kimi Code ${path} returned ${response.status}: ${text}`);
  return JSON.parse(text) as unknown;
};
