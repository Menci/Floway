import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { mountCodexModelsRoutes } from '../../../../src/data-plane/models/codex/routes.ts';
import { authMiddleware, type AuthVars } from '../../../../src/middleware/auth.ts';
import { saveUpstreamForTest } from '../../../repo/upstreams.ts';
import { buildChatGPTUpstreamRecord, requestApp, setupAppTest, warmModelsForTest } from '../../../test-utils/app.ts';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const CODEX_USER_AGENT = 'codex_cli_rs/0.169.0';

describe('Codex models routes', () => {
  it('serves /azure-api.codex/models consistently with /models', async () => {
    const { apiKey, repo } = await setupAppTest();
    await repo.upstreams.deleteAll();
    await saveUpstreamForTest(repo.upstreams, buildChatGPTUpstreamRecord());

    const codexApp = new Hono<{ Variables: AuthVars }>();
    codexApp.use('*', authMiddleware);
    mountCodexModelsRoutes(codexApp);

    await withMockedFetch(
      (request: Request): Response => {
        const url = new URL(request.url);
        if (url.hostname === 'raw.githubusercontent.com') return new Response(null, { status: 404 });
        if (url.pathname === '/backend-api/codex/models') {
          return jsonResponse({
            models: [
              { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', context_window: 272000, max_context_window: 872000 },
            ],
          });
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        await warmModelsForTest();
        const namespaced = await codexApp.request('/azure-api.codex/models', {
          headers: { authorization: `Bearer ${apiKey.key}`, 'user-agent': CODEX_USER_AGENT },
        });
        const shared = await requestApp('/models', {
          headers: { authorization: `Bearer ${apiKey.key}`, 'user-agent': CODEX_USER_AGENT },
        });
        expect(namespaced.status).toBe(200);
        expect(shared.status).toBe(200);
        expect(await namespaced.json()).toEqual(await shared.json());
      },
    );
  });
});
