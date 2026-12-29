import type { InferResponseType } from 'hono/client';

import { api, callApi, type ApiResult } from './client';

export type BootstrapInfo = InferResponseType<(typeof api.api.bootstrap)['$get'], 200>;

export const getBootstrap = (init?: RequestInit): Promise<ApiResult<BootstrapInfo>> =>
  callApi(() => (init === undefined ? api.api.bootstrap.$get() : api.api.bootstrap.$get({}, { init })));
