import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { i18n } from '../../../src/i18n';
import '../../../src/upstreams';
import { upstreamRecord } from '../../api/upstream-fixture';
import { primeDefaultSession } from '../../test-session';
import { creditBalance, usageTotals, pairedUsage } from '../upstreams/ollama-usage-fixture';
import { OllamaUsageCard } from '@floway-dev/upstream-ollama-web';
import { renderInApp } from '@floway-dev/web-winui/testing';

let usageResponse: unknown;

beforeEach(() => {
  primeDefaultSession();
  usageResponse = null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path !== '/api/upstreams/ollama/usage') throw new Error(`Unexpected request to ${path}`);
    return Response.json(usageResponse);
  }));
});

afterEach(() => { vi.unstubAllGlobals(); });

test('successful manual balance refresh clears a persisted failure while displaying the new balance', async () => {
  const record = upstreamRecord('ollama', {
    kind: 'ollama', config: { baseUrl: 'https://ollama.com', cloudUsage: true, apiKeySet: true },
    manual_models: [],
    state: {
      account: null, usageProbe: {
        attemptedAt: 1000, observation: { fetchedAt: 900, data: pairedUsage }, error: 'stored balance error',
      },
    },
  }) as Extract<UpstreamRecord, { kind: 'ollama' }>;
  usageResponse = {
    observation: { fetchedAt: 2000, data: { usage: usageTotals, balance: { ...creditBalance, included: { ...creditBalance.included, balance_usd: 12.5 } } } },
    account: null,
  };
  renderInApp(<OllamaUsageCard record={record} probeRecord={{ ...record }} />);
  expect(screen.getByText(/stored balance error/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('upstreams.editor.ollama.usage.refresh') }));
  expect(await screen.findByText(/12\.5/)).toBeTruthy();
  expect(screen.queryByText(/stored balance error/)).toBeNull();
});
