import { test } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { initRuntimeKind } from '@floway-dev/platform';
import { assertEquals } from '@floway-dev/test-utils';

const getBootstrap = (headers: Record<string, string> = {}) =>
  requestApp('/api/bootstrap', { headers });

const getSiteSettings = (headers: Record<string, string> = {}) =>
  requestApp('/api/site-settings', { headers });

test('an admin reads and stores site settings while public /api/bootstrap projects site_name and runtime', async () => {
  const { adminSession } = await setupAppTest();
  initRuntimeKind('node');

  assertEquals(
    await (await getSiteSettings({ 'x-floway-session': adminSession })).json(),
    {
      site_name: null,
      public_origin: null,
      offload_large_request_fields: null,
      offload_large_request_fields_default: false,
    },
  );

  const put = await requestApp('/api/site-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({
      site_name: '  Menci Gateway  ',
      public_origin: 'https://floway.example.com/',
      offload_large_request_fields: true,
    }),
  });

  assertEquals(put.status, 200);
  assertEquals(await put.json(), {
    site_name: 'Menci Gateway',
    public_origin: 'https://floway.example.com',
    offload_large_request_fields: true,
    offload_large_request_fields_default: false,
  });
  assertEquals(await (await getBootstrap()).json(), {
    site_name: 'Menci Gateway',
    public_origin: 'https://floway.example.com',
    runtime: { kind: 'node', runtimeLocation: 'LOCAL' },
    passkey: { rpId: 'floway.example.com' },
    single_sign_on: null,
  });
  assertEquals(
    await (await getSiteSettings({ 'x-floway-session': adminSession })).json(),
    {
      site_name: 'Menci Gateway',
      public_origin: 'https://floway.example.com',
      offload_large_request_fields: true,
      offload_large_request_fields_default: false,
    },
  );
});

test('clearing the name and resetting offload restores runtime defaults across node and cloudflare', async () => {
  const { adminSession } = await setupAppTest();
  initRuntimeKind('cloudflare');

  const put = (siteName: string | null, publicOrigin: string | null, offloadLargeRequestFields: boolean | null) =>
    requestApp('/api/site-settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
      body: JSON.stringify({
        site_name: siteName,
        public_origin: publicOrigin,
        offload_large_request_fields: offloadLargeRequestFields,
      }),
    });

  const disabled = await put('Temp', 'http://127.0.0.1:5174', false);
  assertEquals(disabled.status, 200);
  assertEquals(await disabled.json(), {
    site_name: 'Temp',
    public_origin: 'http://127.0.0.1:5174',
    offload_large_request_fields: false,
    offload_large_request_fields_default: true,
  });

  const cleared = await put('   ', '   ', null);
  assertEquals(cleared.status, 200);
  assertEquals(await cleared.json(), {
    site_name: null,
    public_origin: null,
    offload_large_request_fields: null,
    offload_large_request_fields_default: true,
  });
  assertEquals((await put(null, '/', null)).status, 400);
  assertEquals((await put(null, 'https://floway.example.com//', null)).status, 400);
  initRuntimeKind('node');
  assertEquals(await (await getBootstrap()).json(), {
    site_name: null,
    public_origin: null,
    runtime: { kind: 'node', runtimeLocation: 'LOCAL' },
    passkey: null,
    single_sign_on: null,
  });
});

test('GET /api/site-settings requires admin credentials', async () => {
  const { repo } = await setupAppTest();
  await repo.users.save({
    id: 2,
    username: 'member',
    email: null,
    passwordHash: 'pbkdf2-sha256$600000$YQ==$YQ==',
    isAdmin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  });
  const memberSession = await repo.sessions.create(2, null);

  assertEquals((await getSiteSettings()).status, 401);
  assertEquals((await getSiteSettings({ 'x-floway-session': memberSession.id })).status, 403);
});
