import type { InferResponseType } from 'hono/client';

import { abortOptions, api, callApi, type ApiResult } from './client';

export type BootstrapInfo = InferResponseType<(typeof api.api.bootstrap)['$get'], 200>;

export const getBootstrap = (signal?: AbortSignal): Promise<ApiResult<BootstrapInfo>> =>
  callApi(() => api.api.bootstrap.$get(undefined, abortOptions(signal)));
