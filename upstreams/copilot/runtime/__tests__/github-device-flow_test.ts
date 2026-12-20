import { expect, test } from 'vitest';

import { USER_AGENT } from '../src/auth.ts';
import { fetchGitHubUser, pollGitHubDeviceFlow, startGitHubDeviceFlow } from '../src/github-device-flow.ts';
import { assertEquals, assertRejects, jsonResponse } from '@floway-dev/test-utils';

test('startGitHubDeviceFlow rejects a success body without a polling interval', async () => {
  await assertRejects(
    () => startGitHubDeviceFlow('github.com', async () => jsonResponse({ device_code: 'device', user_code: 'ABCD', verification_uri: 'https://github.com/login/device', expires_in: 900 })),
    Error,
  );
});

test('pollGitHubDeviceFlow preserves a GitHub HTTP 200 OAuth error', async () => {
  const body = {
    error: 'slow_down',
    error_description: 'Too many requests have been made in the same timeframe.',
    interval: 10,
  };
  assertEquals(await pollGitHubDeviceFlow('github.com', 'device', async () => jsonResponse(body)), body);
});

test('GitHub device flow and user lookup send Copilot User-Agent rather than library or gateway names', async () => {
  const captured: Headers[] = [];
  await startGitHubDeviceFlow('github.com', async (_url, init) => {
    captured.push(new Headers(init?.headers));
    return jsonResponse({ device_code: 'device', user_code: 'ABCD', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
  });
  await pollGitHubDeviceFlow('github.com', 'device', async (_url, init) => {
    captured.push(new Headers(init?.headers));
    return jsonResponse({ access_token: 'gho_token', token_type: 'bearer', scope: 'read:user' });
  });
  await fetchGitHubUser('github.com', 'gho_token', async (_url, init) => {
    captured.push(new Headers(init?.headers));
    return jsonResponse({ login: 'octocat', id: 1, avatar_url: 'https://example.test/a.png' });
  });

  expect(captured).toHaveLength(3);
  for (const headers of captured) {
    expect(headers.get('user-agent')).toBe(USER_AGENT);
  }
  expect(captured[2]!.get('accept')).toBe('application/vnd.github+json');
  expect(captured[2]!.get('x-vscode-user-agent-library-version')).toBe('electron-fetch');
  expect(captured[2]!.get('x-github-api-version')).toBe('2022-11-28');
});
