import type { InferResponseType } from 'hono/client';

import { api, callApi, type ApiResult } from './client';

export type SiteSettings = InferResponseType<(typeof api.api)['site-settings']['$get'], 200>;

export const getSiteSettings = (): Promise<ApiResult<SiteSettings>> =>
  callApi(() => api.api['site-settings'].$get());

export const putSiteSettings = (body: {
  site_name: string | null;
  public_origin: string | null;
  offload_large_request_fields: boolean | null;
}): Promise<ApiResult<SiteSettings>> =>
  callApi(() => api.api['site-settings'].$put({ json: body }));
