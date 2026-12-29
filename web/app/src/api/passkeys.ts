import type { InferRequestType, InferResponseType } from 'hono/client';

import { api, callApi } from './client';

export type PasskeyListResponse = InferResponseType<typeof api.api.users.me.passkeys.$get, 200>;
export type PasskeyRecord = PasskeyListResponse['passkeys'][number];
export type PasskeySignal = NonNullable<PasskeyListResponse['signal']>;

export const startPasskeyLogin = () =>
  callApi(() => api.auth.passkey.login.start.$post());

export const finishPasskeyLogin = (
  body: InferRequestType<typeof api.auth.passkey.login.finish.$post>['json'],
) => callApi(() => api.auth.passkey.login.finish.$post({ json: body }));

export const listOwnPasskeys = () =>
  callApi(() => api.api.users.me.passkeys.$get());

export const startPasskeyRegistration = () =>
  callApi(() => api.api.users.me.passkeys.register.start.$post());

export const finishPasskeyRegistration = (
  body: InferRequestType<typeof api.api.users.me.passkeys.register.finish.$post>['json'],
) => callApi(() => api.api.users.me.passkeys.register.finish.$post({ json: body }));

export const renameOwnPasskey = (id: string, name: string) =>
  callApi(() => api.api.users.me.passkeys[':id'].$patch({ param: { id }, json: { name } }));

export const deleteOwnPasskey = (id: string) =>
  callApi(() => api.api.users.me.passkeys[':id'].$delete({ param: { id } }));
