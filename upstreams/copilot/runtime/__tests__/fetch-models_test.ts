import { test } from 'vitest';

import { fetchCopilotModels } from '../src/fetch-models.ts';
import { clearInProcessCopilotTokenCache } from '../src/index.ts';
import { directFetcher } from '@floway-dev/http';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import { UpstreamModelsUnavailableError, type UpstreamRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

const createRepoAndConfig = (): { config: { id: string; version: number; githubHost: string; githubToken: string }; repo: UpstreamRuntimeRepo } => {
  const id = 'up_copilot_fetch_models_test';
  const githubToken = `ghu_${crypto.randomUUID().replace(/-/g, '')}`;
  const stub: UpstreamRecord = {
    id,
    kind: 'copilot',
    name: 'fetch-models-test',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: null,
    optionOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken, user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({ ...stub, version: 1 }),
      saveState: async () => {},
    },
  });
  clearInProcessCopilotTokenCache();
  return { config: { id, version: 1, githubHost: 'github.com', githubToken }, repo };
};

const copilotTokenResponse = (request: Request): Response | null => {
  const url = new URL(request.url);
  if (url.hostname === 'update.code.visualstudio.com') return jsonResponse(['1.110.1']);
  if (url.pathname === '/copilot_internal/v2/token') {
    return jsonResponse({ token: 'copilot-access-token', expires_at: 4102444800, refresh_in: 3600, endpoints: { api: 'https://api.individual.githubcopilot.com' } });
  }
  return null;
};

test('fetchCopilotModels throws UpstreamModelsUnavailableError with null httpResponse on shape error', async () => {
  const { config, repo } = createRepoAndConfig();

  let thrown: unknown;
  await withMockedFetch(
    request => {
      const preflight = copilotTokenResponse(request);
      if (preflight) return preflight;
      const url = new URL(request.url);
      if (url.pathname === '/models') return jsonResponse({ object: 'list', data: [{ name: 'missing id' }] });
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      try { await fetchCopilotModels(config, directFetcher, repo); } catch (e) { thrown = e; }
    },
  );
  if (!(thrown instanceof UpstreamModelsUnavailableError)) throw new Error('expected UpstreamModelsUnavailableError');
  assertEquals(thrown.httpResponse, null);
});

test('fetchCopilotModels tags the request with the model-access intent and omits content-type', async () => {
  const { config, repo } = createRepoAndConfig();

  let observed: Headers | undefined;
  await withMockedFetch(
    request => {
      const preflight = copilotTokenResponse(request);
      if (preflight) return preflight;
      const url = new URL(request.url);
      if (url.pathname === '/models') {
        observed = request.headers;
        return jsonResponse({ object: 'list', data: [{ id: 'cm-1' }] });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      await fetchCopilotModels(config, directFetcher, repo);
    },
  );

  if (!observed) throw new Error('expected /models fetch to have been observed');
  assertEquals(observed.get('openai-intent'), 'model-access');
  assertEquals(observed.get('x-interaction-type'), 'model-access');
  assertEquals(observed.get('content-type'), null);
});

test('fetchCopilotModels surfaces non-2xx token-exchange JSON bodies on UpstreamModelsUnavailableError', async () => {
  const { config, repo } = createRepoAndConfig();

  let thrown: unknown;
  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/copilot_internal/v2/token') {
        return jsonResponse({ message: 'bad credentials' }, 401);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      try { await fetchCopilotModels(config, directFetcher, repo); } catch (e) { thrown = e; }
    },
  );

  if (!(thrown instanceof UpstreamModelsUnavailableError)) throw new Error('expected UpstreamModelsUnavailableError');
  assertEquals(thrown.httpResponse?.status, 401);
  assertEquals(JSON.parse(thrown.httpResponse?.body ?? ''), { message: 'bad credentials' });
});
