import { describe, expect, it } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { upstreamReadout } from '../../../src/components/upstreams/signals';
import en from '../../../src/i18n/locales/en';
import type { TFunction } from '../../../src/i18n/translation';
import {
  createMockUpstreamWebRegistration,
  createUpstreamWebTestTranslator,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';

const t = createUpstreamWebTestTranslator(en.translation) as unknown as TFunction;
const NOW = Date.parse('2026-07-28T12:00:00.000Z');

describe('upstreamReadout', () => {
  it('delegates plan label and signals to the owning registration and forwards quota display', () => {
    const registration = createMockUpstreamWebRegistration('custom', {
      formatPlanLabel: () => 'Mock Pro',
      buildSignals: (_record, { quotaDisplay }) => [{
        key: 'primary',
        percent: 30,
        value: quotaDisplay === 'used' ? '30%' : '70%',
        label: '5h',
        detail: 'Mock detail',
      }],
    });

    const record = { kind: 'custom', config: {}, state: null } as unknown as UpstreamRecord;
    withMockUpstreamWebRegistrations([registration], () => {
      expect(upstreamReadout(record, t, 'en', NOW, 'remaining')).toEqual({
        plan: 'Mock Pro',
        signals: [{ key: 'primary', percent: 30, value: '70%', label: '5h', detail: 'Mock detail' }],
      });
      expect(upstreamReadout(record, t, 'en', NOW, 'used')).toEqual({
        plan: 'Mock Pro',
        signals: [{ key: 'primary', percent: 30, value: '30%', label: '5h', detail: 'Mock detail' }],
      });
    });
  });

  it('falls back to the localized kind label and empty signals when a registration omits both hooks', () => {
    const registration = createMockUpstreamWebRegistration('custom', { displayName: 'Fallback Custom' });
    const record = { kind: 'custom', config: {}, state: null } as unknown as UpstreamRecord;

    withMockUpstreamWebRegistrations([registration], () => {
      expect(upstreamReadout(record, t, 'en', NOW, 'remaining')).toEqual({
        plan: en.translation.upstreamVendors.custom.kind.label,
        signals: [],
      });
    });
  });
});
