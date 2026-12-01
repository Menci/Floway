import {
  copilotBaseHeaders,
  getCopilotToken,
  isCopilotTokenFetchError,
  type CopilotAuth,
} from './auth.ts';
import type { CopilotModelsResponse } from './types.ts';
import { deleteHeader, headersToWeb, setHeader } from '@floway-dev/http';
import { fetchUpstreamModels, type Fetcher, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

const isCopilotModelsResponse = (value: unknown): value is CopilotModelsResponse => {
  const response = value as CopilotModelsResponse;
  return (
    typeof response?.object === 'string'
    && Array.isArray(response.data)
    && response.data.every(model => typeof model?.id === 'string')
  );
};

// VSCode Copilot Chat tags `/models` calls with the `model-access` intent
// instead of the generic `conversation-agent` one used for generation calls,
// and omits `Content-Type` since the request has no body. Probing both header
// sets returned byte-identical bodies and policy headers, so the only
// motivation is semantic alignment with VSCode's wire shape.
//
// Reference (caozhiyuan/copilot-api uses the same split):
// https://github.com/caozhiyuan/copilot-api/blob/dc3d4aaf249d534bc66d5f1cb221ac29489b9753/src/lib/api-config.ts
const buildModelsHeaders = (token: string): Headers => {
  const requestId = crypto.randomUUID();
  let entries = copilotBaseHeaders();
  entries = setHeader(entries, 'openai-intent', 'model-access');
  entries = setHeader(entries, 'x-interaction-type', 'model-access');
  entries = setHeader(entries, 'x-request-id', requestId);
  entries = setHeader(entries, 'x-agent-task-id', requestId);
  entries = deleteHeader(entries, 'content-type');
  const headers = headersToWeb(entries);
  headers.set('Authorization', `Bearer ${token}`);
  return headers;
};

export const fetchCopilotModels = (
  config: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
): Promise<CopilotModelsResponse> =>
  fetchUpstreamModels(
    async () => {
      try {
        const entry = await getCopilotToken(config, () => Promise.resolve(fetcher), repo);
        return await fetcher(`${entry.baseUrl}/models`, {
          method: 'GET',
          headers: buildModelsHeaders(entry.token),
        });
      } catch (error) {
        if (isCopilotTokenFetchError(error)) {
          return new Response(error.body, {
            status: error.status,
            headers: new Headers(error.headers),
          });
        }
        throw error;
      }
    },
    v => (isCopilotModelsResponse(v) ? v : null),
  );
