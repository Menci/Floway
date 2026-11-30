import { parseOllamaUpstreamConfig } from '../../../config.ts';
import type { OllamaProbeTarget } from '../../../service.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { secret } from '@floway-dev/pipeline';
import { joinBaseAndPath, type UpstreamSnapshot } from '@floway-dev/upstream';

export interface DialHttpFacts {
  readonly 'http.url': string;
  readonly 'http.method': string;
  readonly 'http.headers': HttpHeaders;
  readonly 'http.body': Uint8Array;
}

const textEncoder = new TextEncoder();

export const ollamaTarget = ({ id, kind, config }: UpstreamSnapshot): OllamaProbeTarget => {
  if (kind !== 'ollama') throw new Error(`Expected Ollama upstream, got ${kind}`);
  return { id, config: parseOllamaUpstreamConfig(config) };
};

export const buildOllamaRequest = (
  incomingHeaders: HttpHeaders,
  upstream: UpstreamSnapshot,
  path: string,
  body: Uint8Array,
  contentType: string,
): DialHttpFacts => {
  const { config } = ollamaTarget(upstream);
  let headers = setHeader(incomingHeaders, 'content-type', contentType);
  if (config.apiKey !== undefined) headers = setHeader(headers, 'authorization', secret(`Bearer ${config.apiKey}`));
  return {
    'http.url': joinBaseAndPath(config.baseUrl, path),
    'http.method': 'POST',
    'http.headers': headers,
    'http.body': body,
  };
};

export const buildOllamaJsonRequest = (
  incomingHeaders: HttpHeaders,
  upstream: UpstreamSnapshot,
  path: string,
  body: object,
): DialHttpFacts =>
  buildOllamaRequest(incomingHeaders, upstream, path, textEncoder.encode(JSON.stringify(body)), 'application/json');
