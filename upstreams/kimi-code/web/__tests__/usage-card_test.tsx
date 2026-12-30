import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { kimiCodeWebEn } from '../src/locales/en';
import { KimiCodeUsageCard } from '../src/usage-card';
import { fiveHourOnlyUsage, kimiCodeRecord, monthlyUsage, monthlyUsageWithWeeklyCounter, weeklyUsage } from './fixture';
import { createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

const t = createUpstreamWebTestTranslator({
  upstreamVendors: { 'kimi-code': kimiCodeWebEn },
});

let usageResponse: unknown;

beforeEach(() => {
  usageResponse = null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path !== '/api/upstreams/kimi-code/usage') throw new Error(`Unexpected request to ${path}`);
    return Response.json(usageResponse);
  }));
});

afterEach(() => { vi.unstubAllGlobals(); });

test.each([
  ['monthly windows', monthlyUsage, 'monthly'],
  ['weekly windows', weeklyUsage, 'weekly'],
  ['monthly windows served alongside top-level usage counters', monthlyUsageWithWeeklyCounter, 'monthly'],
] as const)('renders %s without treating the Code breakdown as a quota', (_name, usage, longWindow) => {
  const record = kimiCodeRecord(usage);
  renderInApp(<KimiCodeUsageCard record={record} probeRecord={{ ...record }} />);
  expect(screen.getAllByRole('progressbar')).toHaveLength(2);
  expect(screen.getByText(kimiCodeWebEn.editor.usage.window.five_hour)).toBeTruthy();
  expect(screen.getByText(kimiCodeWebEn.editor.usage.window[longWindow])).toBeTruthy();
  const otherLongWindow = longWindow === 'monthly' ? 'weekly' : 'monthly';
  expect(screen.queryByText(kimiCodeWebEn.editor.usage.window[otherLongWindow])).toBeNull();
  expect(screen.queryAllByText(t('upstreamVendors.kimi-code.editor.usage.monthlyCodeShare', { percent: 40 })))
    .toHaveLength(longWindow === 'monthly' ? 1 : 0);
});

test('renders only the five-hour window when it is the sole pool served', () => {
  const record = kimiCodeRecord(fiveHourOnlyUsage);
  renderInApp(<KimiCodeUsageCard record={record} probeRecord={{ ...record }} />);
  expect(screen.getAllByRole('progressbar')).toHaveLength(1);
  expect(screen.getByText(kimiCodeWebEn.editor.usage.window.five_hour)).toBeTruthy();
  expect(screen.queryByText(kimiCodeWebEn.editor.usage.window.weekly)).toBeNull();
  expect(screen.queryByText(kimiCodeWebEn.editor.usage.window.monthly)).toBeNull();
});

test('a successful quota refresh remains successful when account details are unavailable', async () => {
  const record = kimiCodeRecord();
  record.state!.usageProbe!.error = 'old quota failure';
  record.state!.accountProbe = {
    attemptedAt: 1000,
    error: null,
    observation: {
      fetchedAt: 1000,
      data: { userId: 'fake-user', globalId: null, nickname: 'Old name', status: '', region: '', userLevel: 0, userLevelName: 'Pro', domain: 0, domainName: '', goodsVersion: null, username: null, email: null, bio: null, avatar: null, phone: null, createdTime: null, lastLoginTime: null },
    },
  };
  usageResponse = {
    observation: { fetchedAt: 2000, data: weeklyUsage },
    account: null,
    accountError: 'account details unavailable',
  };
  renderInApp(<KimiCodeUsageCard record={record} probeRecord={{ ...record }} />);
  expect(screen.getByText('Old name')).toBeTruthy();
  expect(screen.getByText(/old quota failure/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: kimiCodeWebEn.editor.usage.refresh }));
  expect(await screen.findByText(kimiCodeWebEn.editor.usage.window.weekly)).toBeTruthy();
  expect(screen.getAllByRole('progressbar')).toHaveLength(2);
  expect(screen.getByText('Old name')).toBeTruthy();
  expect(screen.queryByText(/old quota failure/)).toBeNull();
  expect(screen.getByText(t('upstreamVendors.kimi-code.editor.usage.accountFailed', { message: 'account details unavailable' }))).toBeTruthy();
});
