import type { InferResponseType } from 'hono/client';

import { api, callApi, type ApiResult } from './client';
import type { UserPreferences } from '@floway-dev/gateway-contracts';

type MeResponse = InferResponseType<typeof api.auth.me.$get, 200>;
export type LoginResponse = InferResponseType<typeof api.auth.login.$post, 200>;
type ChangeOwnPasswordResponse = InferResponseType<typeof api.api.users.me.password.$patch, 200>;
type UpdateOwnEmailResponse = InferResponseType<typeof api.api.users.me.email.$patch, 200>;
type UpdateOwnPreferencesResponse = InferResponseType<typeof api.api.users.me.preferences.$patch, 200>;
export type AuthUser = MeResponse['user'];

export const getCurrentSession = (): Promise<ApiResult<MeResponse>> =>
  callApi(() => api.auth.me.$get());

export const login = (body: { username: string; password: string }): Promise<ApiResult<LoginResponse>> =>
  callApi(() => api.auth.login.$post({ json: body }));

/** `callback` is the query string the identity provider returned the browser with. */
export const completeSingleSignOn = (callback: string) =>
  callApi(() => api.auth.oidc.complete.$post({ json: { callback } }));

export const changeOwnPassword = (body: { currentPassword: string; newPassword: string }): Promise<ApiResult<ChangeOwnPasswordResponse>> =>
  callApi(() => api.api.users.me.password.$patch({ json: body }));

export const updateOwnEmail = (body: { email: string | null }): Promise<ApiResult<UpdateOwnEmailResponse>> =>
  callApi(() => api.api.users.me.email.$patch({ json: body }));

export const updateOwnPreferences = (body: Partial<UserPreferences>): Promise<ApiResult<UpdateOwnPreferencesResponse>> =>
  callApi(() => api.api.users.me.preferences.$patch({ json: body }));
