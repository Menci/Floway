import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../../../config.ts';
import { kimiCodeUrl } from '../../../fetch.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export type KimiCodeEndpoint =
  | '/chat/completions'
  | '/responses'
  | '/messages'
  | '/messages/count_tokens';

const jsonEncoder = new TextEncoder();

export const kimiCodeConfig = ({ kind, config }: UpstreamSnapshot): KimiCodeUpstreamConfig => {
  if (kind !== 'kimi-code') throw new TypeError(`Expected kimi-code upstream, got ${kind}`);
  return parseKimiCodeUpstreamConfig(config);
};

export const dropAllInboundHeaders = (): boolean => false;

// https://github.com/anthropics/anthropic-sdk-typescript/blob/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/resources/beta/beta.ts#L622-L635
export const keepAnthropicBetaHeader = (headerName: string): boolean => headerName === 'anthropic-beta';

// Kimi directs the coding service SDK to use the Anthropic and OpenAI APIs.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
export const prepareKimiCodeDialRequest = (
  headers: HttpHeaders,
  upstream: UpstreamSnapshot,
  endpoint: KimiCodeEndpoint,
  body: object,
): {
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': Uint8Array;
} => {
  const { region } = kimiCodeConfig(upstream);
  return {
    'http.url': kimiCodeUrl(region, endpoint),
    'http.method': 'POST',
    'http.headers': setHeader(headers, 'content-type', 'application/json'),
    'http.body': jsonEncoder.encode(JSON.stringify(body)),
  };
};
