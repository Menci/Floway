import { Hono } from 'hono';
import { expect, test } from 'vitest';

import { createNonOpenAIResponsesSourceStore } from '../../../../src/data-plane/chat/openai-responses/items/store.ts';
import { createChatGatewayCtxFromHono } from '../../../../src/data-plane/chat/shared/gateway-ctx.ts';
import { createSidecarCodecFactory, SidecarDomain } from '../../../../src/data-plane/chat/shared/sidecar-codec.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { resolveClientSettings } from '@floway-dev/protocols/common';

const user: User = {
  id: 1, username: 'owner', passwordHash: null, isAdmin: false,
  createdAt: '2026-01-01T00:00:00.000Z', deletedAt: null,
};
test('signs sidecars with the authenticated key secret', async () => {
  const apiKey: ApiKey = {
    id: 'key', userId: 1, name: 'test', key: 'test-key', serverSecret: '11'.repeat(32),
    createdAt: '2026-01-01T00:00:00.000Z', upstreamIds: null, deletedAt: null,
    dumpRetentionSeconds: null,
  };
  const app = new Hono<{
    Variables: AuthVars;
  }>().get('/', async c => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    c.set('clientSettings', resolveClientSettings({}));
    const ctx = createChatGatewayCtxFromHono(c, {
      wantsStream: false, requestBody: { bytes: new Uint8Array(), streamError: null },
      backgroundScheduler: promise => { void promise; },
    }, key => createNonOpenAIResponsesSourceStore(key.id));
    const encoded = await ctx.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode({ value: 1 });
    expect(await createSidecarCodecFactory(apiKey.serverSecret).codecFor(SidecarDomain.TranslatedAssistantTurn).decode(encoded)).toEqual({ value: 1 });
    expect(await createSidecarCodecFactory('22'.repeat(32)).codecFor(SidecarDomain.TranslatedAssistantTurn).decode(encoded)).toBeUndefined();
    return c.text('ok');
  });
  expect((await app.request('/')).status).toBe(200);
});
