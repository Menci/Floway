import { act, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatgptWebRegistration } from '../src';
import type { ChatGPTRecord } from '../src/account';
import { ChatGPTAccountCard } from '../src/account-card';
import { chatgptWebEn } from '../src/locales/en';
import { useQuotaDisplay, WALL_CLOCK_REFRESH_MS } from '@floway-dev/upstream-web';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import {
  createUpstreamWebTestRecord,
  createUpstreamWebTestTranslator,
  setTestQuotaDisplay,
} from '@floway-dev/upstream-web/testing';
import { useLocale } from '@floway-dev/web-i18n';
import { useNow } from '@floway-dev/web-lib';
import { renderInApp } from '@floway-dev/web-winui/testing';

const observed = '2026-07-28T11:00:00.000Z';
const primaryReset = '2026-07-28T13:00:00.000Z';
const secondaryReset = '2026-08-01T12:00:00.000Z';
const record = createUpstreamWebTestRecord<ChatGPTRecord>('', {
  kind: 'chatgpt',
  config: { accounts: [{ email: 'fixture@example.com', chatgptAccountId: 'fixture', chatgptUserId: 'fixture', planType: 'plus' }] },
  state: { accounts: [{ chatgptAccountId: 'fixture', state: 'active', state_updated_at: observed }] },
});

const t = createUpstreamWebTestTranslator({
  upstreamWeb: upstreamWebEn,
  upstreamVendors: { chatgpt: chatgptWebEn },
});

function SignalsPreview({ record: previewRecord }: { record: ChatGPTRecord }) {
  const locale = useLocale();
  const now = useNow(WALL_CLOCK_REFRESH_MS);
  const quotaDisplay = useQuotaDisplay();
  const signals = chatgptWebRegistration.buildSignals?.(previewRecord, { t, locale, now, quotaDisplay }) ?? [];
  return (
    <>
      {signals.map(signal => (
        <span key={signal.key}>
          <span>{signal.value}</span>
          {signal.label !== null && <span>{signal.label}</span>}
        </span>
      ))}
    </>
  );
}

// Control-plane projections retain observed usage and date only known exhausted windows.
const cases = [
  { name: 'primary only', primary: 100, secondary: 35, until: primaryReset },
  { name: 'both known', primary: 100, secondary: 100, until: secondaryReset },
  { name: 'exhausted secondary without reset', primary: 100, secondary: 100, secondaryReset: null, until: primaryReset },
];

beforeEach(() => { setTestQuotaDisplay('remaining'); });
afterEach(() => { vi.useRealTimers(); });

const rateLimited = t('upstreamWeb.signals.rateLimited');
const rateLimitedBadgePrefix = t('upstreamVendors.chatgpt.editor.rateLimitedRelative', { time: '' }).split('(')[0]!;
const rateLimitedUntil = (node: Element | null) =>
  node?.textContent?.startsWith(rateLimitedBadgePrefix) ?? false;
const heavyStatus = (percent: number) => t('upstreamVendors.chatgpt.editor.status.heavy', { percent });
const remaining = (percent: number) => t('upstreamWeb.editor.quotaRemainingPercent', { percent });

describe('ChatGPT projected quota on list and card', () => {
  it.each(cases)('expires the known timer without new traffic: $name', async ({ primary, secondary, until, ...scenario }) => {
    const secondaryResetAt = 'secondaryReset' in scenario ? scenario.secondaryReset : secondaryReset;
    vi.useFakeTimers();
    vi.setSystemTime('2026-07-28T12:00:00.000Z');
    const quota = {
      observed_at: observed,
      active_limit: 'premium',
      primary_used_percent: primary,
      primary_window_minutes: 300,
      primary_reset_after_at: primaryReset,
      secondary_used_percent: secondary,
      secondary_window_minutes: 10_080,
      ...(secondaryResetAt === null ? {} : { secondary_reset_after_at: secondaryResetAt }),
      ratelimited_until: until,
    };
    const projected: ChatGPTRecord = { ...record, chatgpt_quota: { premium: quota } };
    const view = renderInApp(<><div data-testid="list"><SignalsPreview record={projected} /></div><div data-testid="card"><ChatGPTAccountCard record={projected} /></div></>);
    const list = within(screen.getByTestId('list'));
    const card = within(screen.getByTestId('card'));
    expect(list.getByText(rateLimited)).toBeTruthy();
    expect(card.getAllByText((_, node) => rateLimitedUntil(node) && node!.children.length === 0)).toHaveLength(2);

    // Passing the short reset must not clear a genuine later exhausted window.
    await act(async () => {
      vi.setSystemTime(Date.parse(primaryReset) + 1);
      vi.advanceTimersByTime(60_000);
    });
    expect(list.queryByText(rateLimited) !== null).toBe(until === secondaryReset);

    await act(async () => {
      vi.setSystemTime(Date.parse(until) + 1);
      vi.advanceTimersByTime(60_000);
    });
    expect(list.queryByText(rateLimited)).toBeNull();
    expect(card.queryAllByText((_, node) => rateLimitedUntil(node) && node!.children.length === 0)).toHaveLength(0);
    expect(card.getByText(heavyStatus(100))).toBeTruthy();
    expect(list.getAllByText('0%').length).toBeGreaterThan(0);
    expect(card.getAllByText(remaining(0)).length).toBeGreaterThan(0);
    expect(projected.chatgpt_quota?.premium).toEqual(quota);

    const { ratelimited_until: _until, ...unlimited } = quota;
    const fresh: ChatGPTRecord = { ...projected, chatgpt_quota: { premium: { ...unlimited, primary_used_percent: 12, secondary_used_percent: 35 } } };
    view.rerender(<><div data-testid="list"><SignalsPreview record={fresh} /></div><div data-testid="card"><ChatGPTAccountCard record={fresh} /></div></>);
    expect(card.queryByText(heavyStatus(100))).toBeNull();
    expect(list.getByText('88%')).toBeTruthy();
    expect(card.getByText(remaining(88))).toBeTruthy();
    expect(list.queryByText('0%')).toBeNull();
  });
});
