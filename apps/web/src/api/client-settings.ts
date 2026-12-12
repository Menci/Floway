import type { InferResponseType } from 'hono/client';

import { abortOptions, api, callApi, type ApiResult } from './client';
import type { ClientSettingsOverrides } from '@floway-dev/protocols/browser';

export type ClientSettingsSnapshot = InferResponseType<(typeof api.api)['client-settings']['$get'], 200>;

export const getClientSettings = (signal?: AbortSignal): Promise<ApiResult<ClientSettingsSnapshot>> =>
  callApi(() => api.api['client-settings'].$get(undefined, abortOptions(signal)));

export const getCodexModelsPreview = (options?: {
  scoped?: true | undefined;
  upstreamIds?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
}): Promise<ApiResult<{ slugs: string[] }>> => {
  const query = options?.scoped
    ? {
        scoped: 'true' as const,
        ...(options.upstreamIds && options.upstreamIds.length > 0 ? { upstream_id: [...options.upstreamIds] } : {}),
      }
    : {};
  return callApi(() => api.api['client-settings']['codex-models'].$get({ query }, abortOptions(options?.signal)));
};

export const putGlobalClientSettings = (
  settings: ClientSettingsOverrides,
): Promise<ApiResult<{ global: ClientSettingsOverrides }>> =>
  callApi(() => api.api['client-settings'].global.$put({ json: settings }));

export const putOwnClientSettings = (
  settings: ClientSettingsOverrides,
): Promise<ApiResult<{ user: ClientSettingsOverrides }>> =>
  callApi(() => api.api.users.me['client-settings'].$put({ json: settings }));
