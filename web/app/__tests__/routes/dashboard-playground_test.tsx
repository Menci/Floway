import { fireEvent, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../src/api/types';
import { i18n } from '../../src/i18n';
import DashboardPlayground, { clientLoader } from '../../src/routes/dashboard-playground';
import { useAuthStore } from '../../src/stores/auth-store';
import { primeDefaultSession } from '../test-session';
import { renderInApp } from '@floway-dev/web-winui/testing';

const makeKey = (id: string, name: string, suffix: string): ApiKey => ({
  id,
  name,
  key: `sk-test-${suffix}`,
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  last_used_at: null,
  upstream_ids: null,
  dump_retention_seconds: null,
  client_settings: {},
});

afterEach(() => {
  useAuthStore.getState().clear();
  vi.unstubAllGlobals();
});

describe('playground API key ordering', () => {
  it('loads and displays API keys sorted by name and defaults to the first alphabetical key', async () => {
    primeDefaultSession();
    const rawKeys = [
      makeKey('id-1', 'Zulu', '0001'),
      makeKey('id-2', 'key-10', '0002'),
      makeKey('id-3', 'alpha', '0003'),
      makeKey('id-4', 'Key-2', '0004'),
    ];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      if (url.pathname === '/api/keys') return Response.json(rawKeys);
      if (url.pathname === '/api/models') return Response.json({ data: [] });
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    }));

    const loaded = await clientLoader({ request: new Request('http://localhost/dashboard/playground') } as never);
    expect(loaded.keys?.map(key => key.name)).toEqual(['alpha', 'Key-2', 'key-10', 'Zulu']);

    renderInApp(
      <MemoryRouter>
        <DashboardPlayground
          loaderData={{ ...loaded, keys: rawKeys }}
          matches={[] as never}
          params={{}}
        />
      </MemoryRouter>,
    );

    const settingsButton = screen.queryByRole('button', { name: i18n.t('playground.settings.title') });
    if (settingsButton) fireEvent.click(settingsButton);
    const dropdown = screen.getByRole('combobox', { name: i18n.t('playground.key') });
    expect(dropdown.textContent).toContain('alpha (0003)');
    fireEvent.click(dropdown);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'alpha (0003)',
      'Key-2 (0004)',
      'key-10 (0002)',
      'Zulu (0001)',
    ]);
  });
});
