import { describe, expect, it } from 'vitest';

import { chatgptWebRegistration } from '../src';
import type { ChatGPTRecord } from '../src/account';
import { chatgptWebEn } from '../src/locales/en';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createUpstreamWebTestRecord, createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';

const OBSERVED = '2026-07-28T11:00:00.000Z';
const NOW = Date.parse('2026-07-28T12:00:00.000Z');

const t = createUpstreamWebTestTranslator({
  upstreamWeb: upstreamWebEn,
  upstreamVendors: { chatgpt: chatgptWebEn },
});

const RATE_LIMITED = t('upstreamWeb.signals.rateLimited');

const rowOf = (record: ChatGPTRecord) => {
  const plan = chatgptWebRegistration.formatPlanLabel?.(record) ?? chatgptWebEn.kind.label;
  const signals = chatgptWebRegistration.buildSignals?.(record, { t, locale: 'en', now: NOW, quotaDisplay: 'remaining' }) ?? [];
  return [plan, ...signals.map(signal => [signal.value, signal.label].filter(Boolean).join(' '))].join(' | ');
};

describe('ChatGPT signals', () => {
  // A rate limit and a spent window are different facts: the row states the
  // limit rather than inferring it from a percentage that can read low while it
  // holds, and states how long the wait still has to run rather than when it
  // ends. Hours are the largest unit it uses.
  it('states a ChatGPT rate limit last, as the time it still has to run', () => {
    const rowFor = (until: string) => rowOf(createUpstreamWebTestRecord<ChatGPTRecord>('up_chatgpt', {
      kind: 'chatgpt',
      config: { accounts: [{ email: null, chatgptAccountId: 'acct_1', chatgptUserId: null, planType: 'pro' }] },
      state: { accounts: [] },
      chatgpt_quota: {
        premium: { observed_at: OBSERVED, primary_used_percent: 12, primary_window_minutes: 300, ratelimited_until: until },
      },
    }));

    expect(rowFor('2026-07-28T14:30:00.000Z')).toBe(`ChatGPT Pro 200 | 88% 5h | ${RATE_LIMITED} 2h 30m`);
    expect(rowFor('2026-07-28T12:45:00.000Z')).toBe(`ChatGPT Pro 200 | 88% 5h | ${RATE_LIMITED} 45m`);
    // A day out still reads in hours, and any time left never reads as none.
    expect(rowFor('2026-07-30T12:00:00.000Z')).toBe(`ChatGPT Pro 200 | 88% 5h | ${RATE_LIMITED} 48h`);
    expect(rowFor('2026-07-28T12:00:01.000Z')).toBe(`ChatGPT Pro 200 | 88% 5h | ${RATE_LIMITED} 1m`);
  });
});
