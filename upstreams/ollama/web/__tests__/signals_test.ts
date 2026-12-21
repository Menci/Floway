import { describe, expect, it } from 'vitest';

import { ollamaWebRegistration } from '../src/index';
import { ollamaWebEn } from '../src/locales/en';
import type { OllamaRecord } from '../src/usage';
import { creditBalance, legacyBalance, usageTotals } from './usage-fixture';
import type { OllamaUsageData } from '@floway-dev/upstream-ollama-shared';
import { upstreamWebEn } from '@floway-dev/upstream-web/locales/en';
import { createUpstreamWebTestRecord, createUpstreamWebTestTranslator } from '@floway-dev/upstream-web/testing';

const OBSERVED = Date.parse('2026-07-28T11:00:00.000Z');
const NOW = Date.parse('2026-07-28T12:00:00.000Z');

const t = createUpstreamWebTestTranslator({
  upstreamWeb: upstreamWebEn,
  upstreamVendors: { ollama: ollamaWebEn },
});

const ollamaRecord = (data: OllamaUsageData): OllamaRecord =>
  createUpstreamWebTestRecord<OllamaRecord>('up_ollama', {
    kind: 'ollama',
    config: { baseUrl: 'https://ollama.com', cloudUsage: true, apiKeySet: true },
    manual_models: [],
    state: {
      account: { fetchedAt: OBSERVED, plan: 'pro', name: null, email: null },
      usageProbe: {
        attemptedAt: OBSERVED,
        error: null,
        observation: { fetchedAt: OBSERVED, data },
      },
    },
  });

describe('Ollama signals', () => {
  it('shows remaining plan credits against their period allowance', () => {
    const record = ollamaRecord({ balance: creditBalance, usage: usageTotals });
    expect(ollamaWebRegistration.formatPlanLabel(record)).toBe('Ollama Pro');
    const remaining = ollamaWebRegistration.buildSignals(record, { t, locale: 'en', now: NOW, quotaDisplay: 'remaining' });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      key: 'included',
      percent: 70,
      value: '30%',
      label: '$18.00 / $60.00',
    });
    expect(remaining[0]?.detail).toContain('Oct 1, 2026');
    expect(remaining[0]?.detail).toContain('Nov 1, 2026');

    const used = ollamaWebRegistration.buildSignals(record, { t, locale: 'en', now: NOW, quotaDisplay: 'used' });
    expect(used[0]?.label).toBe('$42.00 / $60.00');
  });

  it('shows legacy quota windows and period activity cost with its scope hint', () => {
    const record = ollamaRecord({ balance: legacyBalance, usage: usageTotals });
    const signals = ollamaWebRegistration.buildSignals(record, { t, locale: 'en', now: NOW, quotaDisplay: 'remaining' });
    expect(signals).toMatchObject([
      { key: 'session', percent: 25, value: '75%', label: '5h' },
      { key: 'weekly', percent: 40, value: '60%', label: '7d' },
      { key: 'cost', percent: null, value: '$3.25', label: null },
    ]);
    expect(signals[2]?.detail).toBe('Oct 4, 2026 to Oct 11, 2026: credits this account consumed through model requests, including plan and purchased credits.');
  });
});
