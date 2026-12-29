import { describe, expect, it } from 'vitest';

import { copilotWebRegistration } from '../src';
import { copilotWebEn } from '../src/locales/en';
import type { CopilotRecord } from '../src/quota';
import type { CopilotQuotaSnapshot } from '@floway-dev/upstream-copilot-shared';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createUpstreamWebTestRecord, createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';

const OBSERVED = '2026-07-28T11:00:00.000Z';
const NOW = Date.parse('2026-07-28T12:00:00.000Z');

const t = createUpstreamWebTestTranslator({
  upstreamWeb: upstreamWebEn,
  upstreamVendors: { copilot: copilotWebEn },
});

// Intl writes a narrow no-break space before a day-period (U+202F), which a
// literal expectation cannot spell readably; collapsing it keeps the assertion
// about the layout it is testing.
const normalizeSpaces = (value: string): string => value.replace(/\u202f/g, ' ');

const copilotRecord = (data: CopilotQuotaSnapshot): CopilotRecord =>
  createUpstreamWebTestRecord<CopilotRecord>('up_copilot', {
    kind: 'copilot',
    config: { githubHost: 'github.com', user: { login: '', avatar_url: '', name: null, id: 0 } },
    state: {
      copilotToken: null,
      seat: null,
      quotaSnapshot: { fetchedAt: Date.parse(OBSERVED), data },
    },
  });

const readoutOf = (record: CopilotRecord, quotaDisplay: 'remaining' | 'used' = 'remaining') => ({
  plan: copilotWebRegistration.formatPlanLabel?.(record) ?? copilotWebEn.kind.label,
  signals: copilotWebRegistration.buildSignals?.(record, { t, locale: 'en', now: NOW, quotaDisplay }) ?? [],
});

const rowOf = (record: CopilotRecord) => {
  const { plan, signals } = readoutOf(record);
  return [plan, ...signals.map(signal => [signal.value, signal.label].filter(Boolean).join(' '))].join(' | ');
};

describe('Copilot signals', () => {
  it('meters only the Copilot buckets that are capped, and dates them by the seat reset', () => {
    const record = copilotRecord({
      observed_at: OBSERVED,
      reset_at: '2026-09-01T00:00:00.000Z',
      quotas: {
        chat: { entitlement: -1, quota_remaining: -1, percent_remaining: 100, overage_count: 0, overage_permitted: false, unlimited: true },
        premium_interactions: { entitlement: 300, quota_remaining: 213, percent_remaining: 71, overage_count: 0, overage_permitted: true, unlimited: false },
      },
    });
    expect(rowOf(record)).toBe('Copilot | 71% until Sep 1, 2026');
    // The bucket's own name is what the row had no width for, so it is the tooltip,
    // one fact per line rather than a run the tooltip wraps on its own.
    const detail = readoutOf(record).signals[0]!.detail;
    expect(detail).not.toContain(' - ');
    const lines = detail.split('\n').map(normalizeSpaces);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('71%');
    expect(lines[1]).toContain('Sep 1, 2026, 12:00:00 AM');
    expect(lines[2]).toContain('Jul 28, 2026, 11:00:00 AM');

    const soonRecord = copilotRecord({
      observed_at: OBSERVED,
      reset_at: '2026-08-02T12:00:00.000Z',
      quotas: {
        premium_interactions: { entitlement: 300, quota_remaining: 213, percent_remaining: 71, overage_count: 0, overage_permitted: true, unlimited: false },
      },
    });
    expect(rowOf(soonRecord)).toBe('Copilot | 71% in 5 days');
  });

  it('reads the same reading as remaining by default and as used on request', () => {
    const record = copilotRecord({
      observed_at: OBSERVED,
      reset_at: null,
      quotas: {
        premium_interactions: { entitlement: 300, quota_remaining: 213, percent_remaining: 71, overage_count: 0, overage_permitted: true, unlimited: false },
      },
    });
    expect(rowOf(record)).toBe('Copilot | 71%');
    const used = readoutOf(record, 'used').signals[0]!;
    const remaining = readoutOf(record, 'remaining').signals[0]!;
    expect(used.value).toBe('29%');
    expect(remaining.value).toBe('71%');
    // The severity is a property of the reading, not of the direction shown.
    expect(used.percent).toBe(29);
    expect(remaining.percent).toBe(29);
  });
});
