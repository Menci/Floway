import type { InferResponseType } from 'hono/client';

import { api, callApi, type ApiResult } from './client';

export type PasskeyLoginStartResponse = InferResponseType<typeof api.auth.passkey.login.start.$post, 200>;
export type PasskeyLoginFinishResponse = InferResponseType<typeof api.auth.passkey.login.finish.$post, 200>;
export type PasskeyListResponse = InferResponseType<typeof api.api.users.me.passkeys.$get, 200>;
export type PasskeyRegisterStartResponse = InferResponseType<typeof api.api.users.me.passkeys.register.start.$post, 200>;
export type PasskeyRegisterFinishResponse = InferResponseType<typeof api.api.users.me.passkeys.register.finish.$post, 201>;
export type PasskeyRenameResponse = InferResponseType<(typeof api.api.users.me.passkeys)[':id']['$patch'], 200>;
export type PasskeyDeleteResponse = InferResponseType<(typeof api.api.users.me.passkeys)[':id']['$delete'], 200>;

export type PasskeyRecord = PasskeyListResponse['passkeys'][number];
export type PasskeySignal = NonNullable<PasskeyListResponse['signal']>;

export const startPasskeyLogin = (): Promise<ApiResult<PasskeyLoginStartResponse>> =>
  callApi(() => api.auth.passkey.login.start.$post());

export const finishPasskeyLogin = (body: {
  challengeId: string;
  response: Record<string, unknown>;
}): Promise<ApiResult<PasskeyLoginFinishResponse>> =>
  callApi(() => api.auth.passkey.login.finish.$post({ json: body }));

export const listOwnPasskeys = (): Promise<ApiResult<PasskeyListResponse>> =>
  callApi(() => api.api.users.me.passkeys.$get());

export const startPasskeyRegistration = (): Promise<ApiResult<PasskeyRegisterStartResponse>> =>
  callApi(() => api.api.users.me.passkeys.register.start.$post());

export const finishPasskeyRegistration = (body: {
  challengeId: string;
  name?: string | undefined;
  response: Record<string, unknown>;
}): Promise<ApiResult<PasskeyRegisterFinishResponse>> =>
  callApi(() => api.api.users.me.passkeys.register.finish.$post({ json: body }));

export const renameOwnPasskey = (id: string, name: string): Promise<ApiResult<PasskeyRenameResponse>> =>
  callApi(() => api.api.users.me.passkeys[':id'].$patch({ param: { id }, json: { name } }));

export const deleteOwnPasskey = (id: string): Promise<ApiResult<PasskeyDeleteResponse>> =>
  callApi(() => api.api.users.me.passkeys[':id'].$delete({ param: { id } }));
