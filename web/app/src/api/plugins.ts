import { authFetch } from './auth-fetch';
import type { PluginRuntimeReport, PluginUsageRef } from '@floway-dev/gateway-plugins-shared';
import { errorMessage, errorMessageFromPayload, type ApiResult } from '@floway-dev/web-lib';

export interface PluginsListResponse {
  readonly supported: boolean;
  readonly plugins: readonly PluginRuntimeReport[];
}

export interface PluginConflictPayload {
  readonly error?: string;
  readonly inUse?: readonly PluginUsageRef[];
}

const requestJson = async <T, TRaw = unknown>(
  input: string,
  init?: RequestInit,
): Promise<ApiResult<T, TRaw>> => {
  let response: Response;
  try {
    response = await authFetch(input, init);
  } catch (error) {
    return {
      error: {
        status: 0,
        message: errorMessage(error),
        cause: error,
      },
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (response.ok) {
      return {
        error: {
          status: response.status,
          message: errorMessage(error),
          cause: error,
        },
      };
    }
  }

  if (!response.ok) {
    return {
      error: {
        status: response.status,
        message: errorMessageFromPayload(body) ?? `HTTP ${response.status}`,
        raw: body as TRaw,
      },
    };
  }

  return { data: body as T };
};

export const listPlugins = (signal?: AbortSignal): Promise<ApiResult<PluginsListResponse>> =>
  requestJson<PluginsListResponse>('/api/plugins', signal === undefined ? undefined : { signal });

export const validatePluginArchive = (bytes: ArrayBuffer): Promise<ApiResult<PluginRuntimeReport>> =>
  requestJson<PluginRuntimeReport>('/api/plugins/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });

export const installPluginArchive = (bytes: ArrayBuffer): Promise<ApiResult<PluginRuntimeReport>> =>
  requestJson<PluginRuntimeReport>('/api/plugins', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });

export const upgradePluginArchive = (
  id: string,
  bytes: ArrayBuffer,
): Promise<ApiResult<PluginRuntimeReport, PluginConflictPayload>> =>
  requestJson<PluginRuntimeReport, PluginConflictPayload>(`/api/plugins/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });

export const setPluginEnabled = (
  id: string,
  enabled: boolean,
): Promise<ApiResult<PluginRuntimeReport>> =>
  requestJson<PluginRuntimeReport>(`/api/plugins/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });

export const uninstallPlugin = (
  id: string,
): Promise<ApiResult<{ readonly ok: true }, PluginConflictPayload>> =>
  requestJson<{ readonly ok: true }, PluginConflictPayload>(`/api/plugins/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
