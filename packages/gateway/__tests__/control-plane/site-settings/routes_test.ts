import { test } from 'vitest';

import { requestApp, setupAppTest } from '../../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';

const getSettings = (headers: Record<string, string> = {}) =>
  requestApp('/api/site-settings', { headers });

test('an admin stores the site name and the public read reflects it', async () => {
  const { adminSession } = await setupAppTest();

  const put = await requestApp('/api/site-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ site_name: '  Menci Gateway  ' }),
  });

  assertEquals(put.status, 200);
  assertEquals(await put.json(), { site_name: 'Menci Gateway' });
  assertEquals(await (await getSettings()).json(), { site_name: 'Menci Gateway' });
});

test('clearing the name restores the built-in default', async () => {
  const { adminSession } = await setupAppTest();
  const put = (siteName: string | null) => requestApp('/api/site-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ site_name: siteName }),
  });

  await put('Temp');
  const cleared = await put('   ');

  assertEquals(cleared.status, 200);
  assertEquals(await cleared.json(), { site_name: null });
  assertEquals(await (await getSettings()).json(), { site_name: null });
});

test('only admins can read or change reviewer rules and branding updates preserve them', async () => {
  const { adminSession, repo } = await setupAppTest();
  const url = '/api/site-settings/config';
  const headers = { 'content-type': 'application/json', 'x-floway-session': adminSession };
  const userHeaders = { ...headers, 'x-floway-session': (await repo.sessions.create(2)).id };
  const preview = '/api/site-settings/auto-review-preview';
  assertEquals((await requestApp(preview, {})).status, 401);
  assertEquals((await requestApp(preview, { headers: userHeaders })).status, 403);
  assertEquals(await (await requestApp(preview, { headers })).json(), { slugs: [] });
  const fallbacks = ['team/review-.*', 'codex-auto-review'];
  const body = JSON.stringify({ site_name: 'Team', codex_auto_review_fallbacks: fallbacks });
  assertEquals((await requestApp(url, {})).status, 401);
  assertEquals((await requestApp(url, { headers: userHeaders })).status, 403);
  assertEquals((await requestApp(url, { method: 'PUT', headers: userHeaders, body })).status, 403);
  assertEquals(await (await requestApp(url, { headers })).json(), {
    site_name: null,
    codex_auto_review_fallbacks: ['codex-auto-review'],
  });
  assertEquals((await requestApp(url, { method: 'PUT', headers, body })).status, 200);
  await requestApp('/api/site-settings', { method: 'PUT', headers, body: JSON.stringify({ site_name: 'New' }) });
  assertEquals(await (await requestApp(url, { headers })).json(), {
    site_name: 'New',
    codex_auto_review_fallbacks: fallbacks,
  });
  assertEquals(await (await getSettings()).json(), { site_name: 'New' });
  const update = (changes: object) => requestApp(url, { method: 'PUT', headers, body: JSON.stringify(changes) });
  for (const invalid of [['('], ['  '], 'reviewer', null]) {
    assertEquals((await update({ codex_auto_review_fallbacks: invalid })).status, 400);
  }
  assertEquals((await update({ unknown: [] })).status, 400);
  assertEquals(await (await update({ codex_auto_review_fallbacks: [] })).json(), {
    site_name: 'New',
    codex_auto_review_fallbacks: [],
  });
  await update({ codex_auto_review_fallbacks: fallbacks });
  assertEquals(await (await update({ site_name: null })).json(), {
    site_name: null,
    codex_auto_review_fallbacks: fallbacks,
  });
});
