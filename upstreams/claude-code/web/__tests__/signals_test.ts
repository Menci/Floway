import { describe, expect, it } from 'vitest';

import { claudeCodeWebRegistration } from '../src';
import type { ClaudeCodeRecord } from '../src/account';
import { claudeCodeWebEn } from '../src/locales/en';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createUpstreamWebTestRecord, createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';

const OBSERVED = '2026-07-28T11:00:00.000Z';
const NOW = Date.parse('2026-07-28T12:00:00.000Z');

const t = createUpstreamWebTestTranslator({
  upstreamWeb: upstreamWebEn,
  upstreamVendors: { 'claude-code': claudeCodeWebEn },
});

const RATE_LIMITED = t('upstreamWeb.signals.rateLimited');

const rowOf = (record: ClaudeCodeRecord) => {
  const plan = claudeCodeWebRegistration.formatPlanLabel?.(record) ?? claudeCodeWebEn.kind.label;
  const signals = claudeCodeWebRegistration.buildSignals?.(record, { t, locale: 'en', now: NOW, quotaDisplay: 'remaining' }) ?? [];
  return [plan, ...signals.map(signal => [signal.value, signal.label].filter(Boolean).join(' '))].join(' | ');
};

describe('Claude Code signals', () => {
  it('states a Claude Code shared refusal without promoting model limits to account limits', () => {
    const rowFor = (reset: string | null, representativeClaim: string | null = 'seven_day') =>
      rowOf(createUpstreamWebTestRecord<ClaudeCodeRecord>('up_claude', {
        kind: 'claude-code',
        config: {
          accounts: [{
            email: null,
            accountUuid: 'uuid-1',
            organizationUuid: null,
            subscriptionType: 'max',
            rateLimitTier: 'default_claude_max_20x',
          }],
        },
        state: {
          accounts: [{
            accountUuid: 'uuid-1',
            tokenKind: 'oauth',
            state: 'active',
            stateUpdatedAt: OBSERVED,
            accessToken: null,
            usageProbeSnapshot: null,
            quotaSnapshot: {
              fetchedAt: Date.parse(OBSERVED),
              data: {
                status: 'rejected',
                reset,
                fallbackAvailable: null,
                fallbackPercentage: null,
                representativeClaim,
                overage: null,
                fiveHour: null,
                sevenDay: null,
                raw: {},
              },
            },
          }],
        },
      }));

    expect(rowFor('2026-07-28T15:00:00.000Z')).toBe(`Claude Max 20x | ${RATE_LIMITED} 3h`);
    for (const claim of ['seven_day_overage_included', 'seven_day_opus', 'seven_day_sonnet', 'future_model_limit', null]) {
      expect(rowFor('2026-07-28T15:00:00.000Z', claim)).toBe('Claude Max 20x');
    }
    // The snapshot holds until a response replaces it, so a rejection whose
    // reset has passed is the steady state of an upstream serving again -- the
    // data plane stops gating on it at exactly this instant.
    expect(rowFor('2026-07-28T09:00:00.000Z')).toBe('Claude Max 20x');
    expect(rowFor('2026-07-28T12:00:00.000Z')).toBe('Claude Max 20x');
    // A refusal with no date is not one the router gates on either, so the row
    // does not contradict it by painting one.
    expect(rowFor(null)).toBe('Claude Max 20x');
  });
});
