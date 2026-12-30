import { describe, expect, it } from 'vitest';

import { kimiCodeWebRegistration } from '../src/index';
import { kimiCodeWebEn } from '../src/locales/en';
import { fiveHourOnlyUsage, kimiCodeRecord, monthlyUsage, monthlyUsageWithWeeklyCounter, weeklyUsage } from './fixture';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';

const NOW = Date.parse('2026-07-28T12:00:00.000Z');

const t = createUpstreamWebTestTranslator({
  upstreamWeb: upstreamWebEn,
  upstreamVendors: { 'kimi-code': kimiCodeWebEn },
});

describe('Kimi Code signals', () => {
  it('reports Kimi Code quota independently of optional account details', () => {
    const record = kimiCodeRecord(monthlyUsage);
    expect(kimiCodeWebRegistration.formatPlanLabel(record)).toBeNull();
    expect(kimiCodeWebRegistration.buildSignals(record, { t, locale: 'en', now: NOW, quotaDisplay: 'used' })).toMatchObject([
      { key: 'five_hour', percent: 20, value: '20%', label: '5h' },
      { key: 'monthly', percent: 70, value: '70%', label: 'until Dec 1, 2026' },
    ]);
    expect(
      kimiCodeWebRegistration
        .buildSignals(kimiCodeRecord(weeklyUsage), { t, locale: 'en', now: NOW, quotaDisplay: 'remaining' })
        .map(signal => [signal.key, signal.value, signal.label]),
    ).toEqual([['five_hour', '90%', '5h'], ['weekly', '70%', '7d']]);
    expect(
      kimiCodeWebRegistration
        .buildSignals(kimiCodeRecord(monthlyUsageWithWeeklyCounter), { t, locale: 'en', now: NOW, quotaDisplay: 'used' })
        .map(signal => [signal.key, signal.value, signal.label]),
    ).toEqual([['five_hour', '20%', '5h'], ['monthly', '70%', 'until Dec 1, 2026']]);
    expect(
      kimiCodeWebRegistration
        .buildSignals(kimiCodeRecord(fiveHourOnlyUsage), { t, locale: 'en', now: NOW, quotaDisplay: 'used' })
        .map(signal => [signal.key, signal.value, signal.label]),
    ).toEqual([['five_hour', '40%', '5h']]);

    record.state!.accountProbe = {
      attemptedAt: 1000,
      error: null,
      observation: {
        fetchedAt: 1000,
        data: { userId: 'fake-user', globalId: null, nickname: '', status: '', region: '', userLevel: 0, userLevelName: 'Pro', domain: 0, domainName: '', goodsVersion: null, username: null, email: null, bio: null, avatar: null, phone: null, createdTime: null, lastLoginTime: null },
      },
    };
    expect(kimiCodeWebRegistration.formatPlanLabel(record)).toBe('Kimi Pro');
    expect(kimiCodeWebRegistration.buildSignals(kimiCodeRecord(null), { t, locale: 'en', now: NOW, quotaDisplay: 'remaining' })).toEqual([]);
  });
});
