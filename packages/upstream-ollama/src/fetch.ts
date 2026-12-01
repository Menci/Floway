// HTTP transport for Ollama catalog and account/usage auxiliary endpoints.
//
// Endpoint paths are fixed: ollama.com and a self-hosted daemon serve the
// same routes from the same Go binary, so there is no pathOverrides escape
// hatch the way the generic custom provider needs.

import type { OllamaUpstreamConfig } from './config.ts';
import { joinBaseAndPath, type Fetcher, type FetchInit } from '@floway-dev/upstream';

export const ollamaUrl = (config: OllamaUpstreamConfig, path: string): string =>
  joinBaseAndPath(config.baseUrl, path);

const toBodyInit = (body: Uint8Array | BodyInit | null | undefined): BodyInit | null | undefined => {
  if (body instanceof Uint8Array) {
    return body.buffer instanceof ArrayBuffer
      ? (body as Uint8Array<ArrayBuffer>)
      : new Uint8Array(body);
  }
  return body;
};

type OllamaDirectInit = Omit<FetchInit, 'body'> & {
  body?: Uint8Array | BodyInit | null | undefined;
};

const ollamaDirectFetch = async (
  config: OllamaUpstreamConfig,
  path: string,
  init: OllamaDirectInit,
  fetcher: Fetcher,
): Promise<Response> => {
  const headers = new Headers(init.headers);
  if (config.apiKey !== undefined) headers.set('Authorization', `Bearer ${config.apiKey}`);
  if (init.body !== undefined && init.body !== null && !headers.has('Content-Type') && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  return await fetcher(ollamaUrl(config, path), { ...init, body: toBodyInit(init.body), headers });
};

export const ollamaFetchTags = (config: OllamaUpstreamConfig, init: OllamaDirectInit, fetcher: Fetcher): Promise<Response> =>
  ollamaDirectFetch(config, '/api/tags', init, fetcher);
export const ollamaFetchShow = (config: OllamaUpstreamConfig, init: OllamaDirectInit, fetcher: Fetcher): Promise<Response> =>
  ollamaDirectFetch(config, '/api/show', init, fetcher);
// Account-level usage windows. Cloud-only — see usage-probe.ts for the
// endpoint's provenance and the shape it returns.
export const ollamaFetchUsage = (config: OllamaUpstreamConfig, init: OllamaDirectInit, fetcher: Fetcher): Promise<Response> =>
  ollamaDirectFetch(config, '/api/usage', init, fetcher);
// Current account balance; rate-limited independently of inference.
// https://github.com/ollama/ollama/blob/eab97e9f92b9a25c2d52d2cc6c1b1c99bd9fae21/docs/api/balance.mdx
export const ollamaFetchBalance = (config: OllamaUpstreamConfig, init: OllamaDirectInit, fetcher: Fetcher): Promise<Response> =>
  ollamaDirectFetch(config, '/api/balance', init, fetcher);
// The account behind the API key: identity and the plan it is on. POST-only —
// the endpoint answers 405 to GET. See account-probe.ts for the body's shape.
export const ollamaFetchMe = (config: OllamaUpstreamConfig, init: OllamaDirectInit, fetcher: Fetcher): Promise<Response> =>
  ollamaDirectFetch(config, '/api/me', init, fetcher);
