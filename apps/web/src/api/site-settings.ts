import type { InferResponseType } from 'hono/client';

import { api, callApi, type ApiResult } from './client';

export type SiteSettings = InferResponseType<(typeof api.api)['site-settings']['$get'], 200>;

export const getSiteSettings = (): Promise<ApiResult<SiteSettings>> =>
  callApi(() => api.api['site-settings'].$get());

type AdminSiteSettings = InferResponseType<(typeof api.api)['site-settings']['config']['$get'], 200>;

export const getAdminSiteSettings = (): Promise<ApiResult<AdminSiteSettings>> =>
  callApi(() => api.api['site-settings'].config.$get());

export const getAutoReviewPreview = () =>
  callApi(() => api.api['site-settings']['auto-review-preview'].$get());

export const putSiteSettings = (body: Partial<AdminSiteSettings>) =>
  callApi(() => api.api['site-settings'].config.$put({ json: body }));
