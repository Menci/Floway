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
    { site_name: null },
  );

  const put = await requestApp('/api/site-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ site_name: '  Menci Gateway  ' }),
  });

  assertEquals(put.status, 200);
  assertEquals(await put.json(), { site_name: 'Menci Gateway' });
  assertEquals(await (await getBootstrap()).json(), {
    site_name: 'Menci Gateway',
    runtime: { kind: 'node', runtimeLocation: 'LOCAL' },
    single_sign_on: null,
  });
  assertEquals(
    await (await getSiteSettings({ 'x-floway-session': adminSession })).json(),
    { site_name: 'Menci Gateway' },
  );
});

test('clearing the name restores the built-in default', async () => {
  const { adminSession } = await setupAppTest();
  initRuntimeKind('node');
  const put = (siteName: string | null) => requestApp('/api/site-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ site_name: siteName }),
  });

  await put('Temp');
  const cleared = await put('   ');

  assertEquals(cleared.status, 200);
  assertEquals(await cleared.json(), { site_name: null });
  assertEquals(await (await getBootstrap()).json(), {
    site_name: null,
    runtime: { kind: 'node', runtimeLocation: 'LOCAL' },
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
