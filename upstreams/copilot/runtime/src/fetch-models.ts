import {
  acquireCopilotToken,
  buildCopilotModelAccessHeaders,
  isCopilotTokenFetchError,
  type CopilotAuth,
} from './auth.ts';
import type { CopilotModelsResponse } from './types.ts';
import type { Fetcher } from '@floway-dev/http';
import { encodeJsonBody } from '@floway-dev/json-shared';
import { hasHeader, headersToPlainEntries, setHeader } from '@floway-dev/pipeline';
import { type BufferedHttpBody } from '@floway-dev/protocols/common';
import {
  fetchUpstreamModels,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const toOwnedBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const bufferedBodyToResponseBody = (body: BufferedHttpBody): BodyInit | null => {
  switch (body.kind) {
  case 'none':
    return null;
  case 'json':
    return toOwnedBytes(encodeJsonBody(body.value));
  case 'text':
    return body.text;
  case 'bytes':
    return toOwnedBytes(body.bytes);
  }
};

const isCopilotModelsResponse = (value: unknown): value is CopilotModelsResponse => {
  const response = value as CopilotModelsResponse;
  return (
    typeof response?.object === 'string'
    && Array.isArray(response.data)
    && response.data.every(model => typeof model?.id === 'string')
  );
};

// Catalog fetch over Copilot's authenticated API using the `model-access`
// identity (and no `Content-Type` header). Token-exchange HTTP failures
// surface as HTTP Responses so fetchUpstreamModels reports their status/body.
//
// Reference (caozhiyuan/copilot-api uses the same `model-access` intent):
// https://github.com/caozhiyuan/copilot-api/blob/dc3d4aaf249d534bc66d5f1cb221ac29489b9753/src/lib/api-config.ts
const copilotFetchModels = async (
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
): Promise<Response> => {
  try {
    const { token: entry } = await acquireCopilotToken(auth, fetcher, repo);
    return await fetcher(`${entry.baseUrl}/models`, {
      method: 'GET',
      headers: buildCopilotModelAccessHeaders(entry.token),
    });
  } catch (error) {
    if (!isCopilotTokenFetchError(error)) throw error;
    const headers = error.body.kind === 'json' && !hasHeader(error.head.headers, 'content-type')
      ? setHeader(error.head.headers, 'content-type', 'application/json')
      : error.head.headers;
    return new Response(bufferedBodyToResponseBody(error.body), {
      status: error.head.status,
      headers: new Headers(headersToPlainEntries(headers)),
    });
  }
};

export const fetchCopilotModels = (
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
): Promise<CopilotModelsResponse> =>
  fetchUpstreamModels(
    () => copilotFetchModels(auth, fetcher, repo),
    v => (isCopilotModelsResponse(v) ? v : null),
  );
