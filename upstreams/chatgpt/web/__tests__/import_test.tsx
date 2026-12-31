import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatgptWebRegistration } from '../src';
import type { ChatGPTRecord } from '../src/account';
import { chatgptWebEn } from '../src/locales/en';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createUpstreamWebTestRecord, UpstreamConfigSectionHarness } from '@floway-dev/upstream-web/testing';
import { settle } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

const PREVIEW_PATH = '/api/upstreams/chatgpt/import/preview';
const EXCHANGE_PATH = '/api/upstreams/chatgpt/import/exchange';

const record = createUpstreamWebTestRecord<ChatGPTRecord>('up_chatgpt', {
  name: 'ChatGPT',
  kind: 'chatgpt',
  config: { accounts: [] },
  state: { accounts: [] },
});

const twoAccounts = JSON.stringify({
  accounts: [
    { platform: 'openai', type: 'oauth', credentials: { access_token: 'first' } },
    { platform: 'openai', type: 'oauth', credentials: { access_token: 'second' } },
  ],
});

const candidate = (sourceIndex: number, overrides: Record<string, unknown> = {}) => ({
  sourceIndex,
  name: null,
  email: null,
  chatgptAccountId: null,
  chatgptUserId: null,
  planType: null,
  renewable: false,
  expiresAt: null,
  issues: [],
  ...overrides,
});

let fetchMock: ReturnType<typeof vi.fn>;
let previewCandidates: unknown[];

const bodyOf = (path: string): Record<string, unknown> | null => {
  const call = fetchMock.mock.calls.find(([input]) => String(input).includes(path));
  return call ? JSON.parse(String((call[1] as RequestInit | undefined)?.body)) as Record<string, unknown> : null;
};

beforeEach(() => {
  previewCandidates = [candidate(0), candidate(1)];
  sessionStorage.clear();
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    if (pathname === PREVIEW_PATH) return Response.json({ candidates: previewCandidates });
    if (pathname === EXCHANGE_PATH) return Response.json({ patch: { config: { accounts: [] }, state: { accounts: [] } } });
    throw new Error(`Unexpected request to ${pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => { vi.unstubAllGlobals(); });

const openImport = async () => {
  renderInApp(<UpstreamConfigSectionHarness record={record} registration={chatgptWebRegistration} />);
  await settle();
};

describe('ChatGPT credential import', () => {
  it('will not import a document the operator has not previewed', async () => {
    await openImport();
    fireEvent.change(screen.getByRole('textbox', { name: upstreamWebEn.editor.oauth.credentialJson }), { target: { value: twoAccounts } });
    fireEvent.click(screen.getByRole('button', { name: upstreamWebEn.editor.oauth.import }));
    await settle();

    expect(await screen.findByText(chatgptWebEn.editor.import.previewFirst)).toBeTruthy();
    expect(bodyOf(EXCHANGE_PATH)).toBeNull();
  });

  it('discards a delayed preview after the document changes', async () => {
    await openImport();
    const pending = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);
    const input = screen.getByRole('textbox', { name: upstreamWebEn.editor.oauth.credentialJson });
    fireEvent.change(input, { target: { value: twoAccounts } });
    fireEvent.click(screen.getByRole('button', { name: chatgptWebEn.editor.import.preview }));
    expect(bodyOf(PREVIEW_PATH)?.raw_json).toEqual(twoAccounts);
    fireEvent.change(input, { target: { value: '{}' } });
    pending.resolve(Response.json({ candidates: previewCandidates }));
    await settle();
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
  });

  it('imports the account the operator picked out of the preview', async () => {
    await openImport();
    fireEvent.change(screen.getByRole('textbox', { name: upstreamWebEn.editor.oauth.credentialJson }), { target: { value: twoAccounts } });
    fireEvent.click(screen.getByRole('button', { name: chatgptWebEn.editor.import.preview }));
    await settle();

    // Two usable candidates, so neither is chosen for the operator.
    fireEvent.click(screen.getByRole('button', { name: upstreamWebEn.editor.oauth.import }));
    await settle();
    expect(await screen.findByText(chatgptWebEn.editor.import.selectAccount)).toBeTruthy();

    fireEvent.click(screen.getAllByRole('radio')[1]!);
    fireEvent.click(screen.getByRole('button', { name: upstreamWebEn.editor.oauth.import }));
    await settle();

    expect(bodyOf(EXCHANGE_PATH)?.json).toEqual({ raw_json: twoAccounts, source_index: 1 });
  });

  it('preselects the one candidate a document can import, and refuses the rest', async () => {
    previewCandidates = [candidate(0, { issues: ['tokens.access_token must be a non-empty string'] }), candidate(1)];
    await openImport();
    fireEvent.change(screen.getByRole('textbox', { name: upstreamWebEn.editor.oauth.credentialJson }), { target: { value: twoAccounts } });
    fireEvent.click(screen.getByRole('button', { name: chatgptWebEn.editor.import.preview }));
    await settle();

    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios[0]!.disabled).toBe(true);
    expect(radios[1]!.checked).toBe(true);
    expect(screen.getByText('tokens.access_token must be a non-empty string')).toBeTruthy();
  });
});
