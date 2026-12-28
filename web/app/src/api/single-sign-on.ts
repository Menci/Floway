import type { InferResponseType } from 'hono/client';

import { api, callApi, type ApiResult } from './client';

export type SingleSignOnSettings = InferResponseType<(typeof api.api)['single-sign-on']['$get'], 200>;

export const getSingleSignOn = (): Promise<ApiResult<SingleSignOnSettings>> =>
  callApi(() => api.api['single-sign-on'].$get());

export const putSingleSignOn = (settings: SingleSignOnSettings): Promise<ApiResult<SingleSignOnSettings>> =>
  callApi(() => api.api['single-sign-on'].$put({ json: settings }));

export const testSingleSignOn = (issuer: string): Promise<ApiResult<{ ok: boolean }>> =>
  callApi(() => api.api['single-sign-on'].test.$post({ json: { issuer } }));
