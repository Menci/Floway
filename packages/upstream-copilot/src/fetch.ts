import { copilotAuthedFetch, isCopilotTokenFetchError, type CopilotAuth } from './auth.ts';
import type { FetchInit, UpstreamFetchOptions, UpstreamRuntimeRepo } from '@floway-dev/upstream';

export type CopilotFetchConfig = CopilotAuth;

export interface CopilotCatalogFetchOptions extends UpstreamFetchOptions {
  repo: UpstreamRuntimeRepo;
}

// Catalog fetch over Copilot's authenticated API. Token-exchange failures
// surface as HTTP Responses so fetchUpstreamModels reports their status/body.
export const copilotFetchModels = (
  config: CopilotFetchConfig,
  init: FetchInit,
  options: CopilotCatalogFetchOptions,
): Promise<Response> =>
  copilotAuthedFetch('/models', init, config, {
    headers: options.extraHeaders,
    fetcher: options.fetcher,
    repo: options.repo,
    wrapUpstreamCall: options.wrapUpstreamCall,
  }).catch(error => {
    if (!isCopilotTokenFetchError(error)) throw error;
    return new Response(error.body, {
      status: error.status,
      headers: new Headers(error.headers),
    });
  });
