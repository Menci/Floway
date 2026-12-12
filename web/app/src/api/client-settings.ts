import type { InferResponseType } from 'hono/client';

import { api, callApi, type ApiResult } from './client';
import type { ClientSettingsOverrides } from '@floway-dev/gateway-contracts';

export type ClientSettingsSnapshot = InferResponseType<(typeof api.api)['client-settings']['$get'], 200>;

export const getClientSettings = (): Promise<ApiResult<ClientSettingsSnapshot>> =>
  callApi(() => api.api['client-settings'].$get());

export const putGlobalClientSettings = (
  settings: ClientSettingsOverrides,
): Promise<ApiResult<{ global: ClientSettingsOverrides }>> =>
  callApi(() => api.api['client-settings'].global.$put({ json: settings }));

export const putOwnClientSettings = (
  settings: ClientSettingsOverrides,
): Promise<ApiResult<{ user: ClientSettingsOverrides }>> =>
  callApi(() => api.api.users.me['client-settings'].$put({ json: settings }));
