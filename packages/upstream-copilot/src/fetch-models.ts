import { copilotAuthedFetch, isCopilotTokenFetchError, type CopilotAuth } from './auth.ts';
import type { CopilotModelsResponse } from './types.ts';
import type { Fetcher, HttpHeaderLines } from '@floway-dev/http';
import { fetchUpstreamModels, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

const isCopilotModelsResponse = (value: unknown): value is CopilotModelsResponse => {
  const response = value as CopilotModelsResponse;
  return (
    typeof response?.object === 'string'
    && Array.isArray(response.data)
    && response.data.every(model => typeof model?.id === 'string')
  );
};

// VSCode Copilot Chat tags `/models` calls with the `model-access` intent
// instead of the generic `conversation-agent` one used for generation calls,
// and omits `Content-Type` since the request has no body. Probing both header
// sets returned byte-identical bodies and policy headers, so the only
// motivation is semantic alignment with VSCode's wire shape.
//
// Reference (caozhiyuan/copilot-api uses the same split):
// https://github.com/caozhiyuan/copilot-api/blob/dc3d4aaf249d534bc66d5f1cb221ac29489b9753/src/lib/api-config.ts
const MODELS_HEADER_OVERRIDES: HttpHeaderLines = [
  ['openai-intent', 'model-access'],
  ['x-interaction-type', 'model-access'],
  ['content-type', ''],
];

// Catalog fetch over Copilot's authenticated API. Token-exchange failures
// surface as HTTP Responses so fetchUpstreamModels reports their status/body.
const copilotFetchModels = (
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
): Promise<Response> =>
  copilotAuthedFetch('/models', { method: 'GET' }, auth, {
    headers: MODELS_HEADER_OVERRIDES,
    fetcher,
    repo,
  }).catch(error => {
    if (!isCopilotTokenFetchError(error)) throw error;
    return new Response(error.body, {
      status: error.status,
      headers: new Headers(error.headers),
    });
  });

export const fetchCopilotModels = (
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
): Promise<CopilotModelsResponse> =>
  fetchUpstreamModels(
    () => copilotFetchModels(auth, fetcher, repo),
    v => (isCopilotModelsResponse(v) ? v : null),
  );
