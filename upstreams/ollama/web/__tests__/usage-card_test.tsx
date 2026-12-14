import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ollamaWebEn } from '../src/locales/en';
import type { OllamaRecord } from '../src/usage';
import { OllamaUsageCard } from '../src/usage-card';
import { creditBalance, pairedUsage, usageTotals } from './usage-fixture';
import { createUpstreamWebTestRecord } from '@floway-dev/upstream-web/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

let usageResponse: unknown;

beforeEach(() => {
  usageResponse = null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path !== '/api/upstreams/ollama/usage') throw new Error(`Unexpected request to ${path}`);
    return Response.json(usageResponse);
  }));
});

afterEach(() => { vi.unstubAllGlobals(); });

test('successful manual balance refresh clears a persisted failure while displaying the new balance', async () => {
  const record = createUpstreamWebTestRecord<OllamaRecord>('ollama', {
    kind: 'ollama',
    config: { baseUrl: 'https://ollama.com', cloudUsage: true, apiKeySet: true },
    manual_models: [],
    state: {
      account: null,
      usageProbe: {
        attemptedAt: 1000,
        observation: { fetchedAt: 900, data: pairedUsage },
        error: 'stored balance error',
      },
    },
  });
  usageResponse = {
    observation: { fetchedAt: 2000, data: { usage: usageTotals, balance: { ...creditBalance, included: { ...creditBalance.included, balance_usd: 12.5 } } } },
    account: null,
  };
  renderInApp(<OllamaUsageCard record={record} probeRecord={{ ...record }} />);
  expect(screen.getByText(/stored balance error/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: ollamaWebEn.editor.usage.refresh }));
  expect(await screen.findByText(/12\.5/)).toBeTruthy();
  expect(screen.queryByText(/stored balance error/)).toBeNull();
});
