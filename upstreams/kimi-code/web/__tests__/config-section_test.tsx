import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { kimiCodeWebRegistration } from '../src/index';
import { kimiCodeWebEn } from '../src/locales/en';
import { currentUsage, kimiCodeRecord } from './fixture';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { UpstreamConfigSectionHarness } from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

let usageRequests: unknown[];

beforeEach(() => {
  usageRequests = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path !== '/api/upstreams/kimi-code/usage') throw new Error(`Unexpected request to ${path}`);
    usageRequests.push(JSON.parse(String(init?.body)));
    return Response.json({ observation: { fetchedAt: 2000, data: currentUsage }, account: null, accountError: null });
  }));
});

afterEach(() => { vi.unstubAllGlobals(); });

test('quota refresh uses the edited region and API key', async () => {
  renderInApp(<UpstreamConfigSectionHarness record={kimiCodeRecord()} registration={kimiCodeWebRegistration} />);
  fireEvent.click(screen.getByRole('radio', { name: kimiCodeWebEn.editor.regions.overseas }));
  fireEvent.change(screen.getByLabelText(upstreamWebEn.editor.fields.apiKey), { target: { value: 'sk-kimi-fake-replacement' } });
  expect(screen.queryAllByRole('progressbar')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: kimiCodeWebEn.editor.usage.load }));
  await waitFor(() => expect(usageRequests).toHaveLength(1));
  expect(usageRequests[0]).toEqual({
    record: expect.objectContaining({ config: { region: 'overseas', apiKey: 'sk-kimi-fake-replacement' } }),
  });
});
