import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { claudeCodeWebRegistration } from '../src';
import type { ClaudeCodeRecord } from '../src/account';
import { createUpstreamWebTestRecord, UpstreamConfigSectionHarness } from '@floway-dev/upstream-web/testing';
import { settle } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

const AUTHORIZE_URL_PATH = '/api/upstreams/claude-code/oauth/authorize-url';

const record = createUpstreamWebTestRecord<ClaudeCodeRecord>('up_claude', {
  name: 'Claude',
  kind: 'claude-code',
  config: { accounts: [] },
  state: { accounts: [] },
});

let pendingDigests: Array<{ verifier: string; resolve: () => void }>;
let postedStates: string[];

const stashed = (flowKind: string) => {
  const raw = sessionStorage.getItem(`floway-pkce:claude-code:${flowKind}`);
  return raw === null ? null : JSON.parse(raw) as { verifier: string; state: string };
};

beforeEach(() => {
  pendingDigests = [];
  postedStates = [];
  sessionStorage.clear();
  vi.spyOn(crypto.subtle, 'digest').mockImplementation((_algorithm, data) => {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const verifier = new TextDecoder().decode(bytes);
    return new Promise<ArrayBuffer>(resolve => {
      pendingDigests.push({ verifier, resolve: () => resolve(new Uint8Array(32).buffer) });
    });
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    if (pathname !== AUTHORIZE_URL_PATH) throw new Error(`Unexpected request to ${pathname}`);
    const body = JSON.parse(String(init?.body)) as { state: string };
    postedStates.push(body.state);
    return Response.json({ authorize_url: `https://claude.ai/oauth/authorize?state=${body.state}` });
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OAuth authorize-url preparation', () => {
  it('keeps the stashed verifier with the authorize URL when a superseded run resolves last', async () => {
    renderInApp(<UpstreamConfigSectionHarness record={record} registration={claudeCodeWebRegistration} />);
    await settle();

    fireEvent.click(screen.getByRole('tab', { name: 'Setup Token' }));
    await settle();
    fireEvent.click(screen.getByRole('tab', { name: 'OAuth' }));
    await settle();
    expect(pendingDigests).toHaveLength(3);

    // Newest first: the two superseded runs then finish their crypto against a
    // generation that has already moved on.
    pendingDigests[2]!.resolve();
    await settle();
    pendingDigests[1]!.resolve();
    pendingDigests[0]!.resolve();
    await settle();

    expect(postedStates).toHaveLength(1);
    const expectedState = postedStates[0]!;
    const link = await screen.findByRole('link');
    expect(link.getAttribute('href')).toBe(`https://claude.ai/oauth/authorize?state=${expectedState}`);
    expect(stashed('oauth')).toEqual({ verifier: pendingDigests[2]!.verifier, state: expectedState });
    expect(stashed('setup-token')).toBeNull();
  });
});
