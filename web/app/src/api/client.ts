import { hc } from 'hono/client';

import {
  flowaySessionHeader,
  getSessionToken,
  invalidateSession,
} from '../auth/session';
import type { ControlPlaneAppType as AppType } from '@floway-dev/gateway/app-type';
import {
  abortOptions,
  callApi,
  callApiNoContent,
  type ApiCallResult,
  type ApiResult,
  type GlobalError,
} from '@floway-dev/web-lib';

export {
  abortOptions,
  callApi,
  callApiNoContent,
  type ApiCallResult,
  type ApiResult,
  type GlobalError,
};

export const authFetch = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const headers = new Headers(init?.headers);
  const token = getSessionToken();
  if (token) headers.set(flowaySessionHeader, token);

  const response = await fetch(input, { ...init, headers });
  if (response.status === 401) {
    invalidateSession(token);
  }
  return response;
};

export const api = hc<AppType>('/', { fetch: authFetch });
