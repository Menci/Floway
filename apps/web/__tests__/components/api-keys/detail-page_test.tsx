import { act, fireEvent, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../../src/api/types';
import { useApiKeysDataStore } from '../../../src/components/api-keys/data-store';
import { ApiKeyDetailPage } from '../../../src/components/api-keys/detail-page';
import { OutcomeToastProvider } from '../../../src/components/ui/outcome-toast';
import { i18n } from '../../../src/i18n';
import { renderInApp } from '../../render';

const savedKey: ApiKey = {
  id: 'key-1',
  name: 'Saved key',
  key: 'sk-saved',
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  last_used_at: null,
  upstream_ids: null,
  randomize_upstreams: false,
  dump_retention_seconds: 3600,
  responses_retention_seconds: 0,
};

const renderDetail = (initialKey: ApiKey | null, initialPath = initialKey ? `/dashboard/services/api-keys/${initialKey.id}` : '/dashboard/services/api-keys/new') => {
  const router = createMemoryRouter([
    { path: '/dashboard/services/api-keys', Component: () => <div>Keys list</div> },
    {
      path: '/dashboard/services/api-keys/:keyId',
      Component: () => (
        <OutcomeToastProvider>
          <ApiKeyDetailPage
            initialKey={initialKey}
            models={[]}
            upstreams={[]}
          />
        </OutcomeToastProvider>
      ),
    },
  ], { initialEntries: [initialPath] });
  return { router, ...renderInApp(<RouterProvider router={router} />) };
};

afterEach(() => {
  useApiKeysDataStore.getState().reset();
  vi.unstubAllGlobals();
});

describe('API key detail subpage', () => {
  it('converts a created key in place to edit mode and reloads all keys when saved without returning', async () => {
    const created: ApiKey = { ...savedKey, id: 'key-new', name: 'Created key', dump_retention_seconds: null };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/keys' && init?.method === 'POST') return Response.json(created, { status: 201 });
      if (String(input) === '/api/keys' && (!init?.method || init.method === 'GET')) return Response.json([created, savedKey]);
      return Response.json({ error: 'no lease in test' }, { status: 500 });
    });
    vi.stubGlobal('fetch', fetch);

    const { router } = renderDetail(null);

    expect(screen.queryByText(i18n.t('apiKeys.actions.rotate'))).toBeNull();
    expect(screen.queryByText(i18n.t('apiKeys.configuration.title'))).toBeNull();
    expect(screen.queryByText(i18n.t('apiKeys.form.customKey'))).toBeNull();

    await act(async () => {
      fireEvent.change(screen.getByLabelText(i18n.t('apiKeys.form.name')), { target: { value: 'Created key' } });
    });
    await act(async () => {
      screen.getByRole('button', { name: i18n.t('apiKeys.actions.create') }).click();
    });

    expect(fetch).toHaveBeenCalledWith('/api/keys', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"key_source":"generate"'),
    }));
    expect(fetch).toHaveBeenCalledWith('/api/keys', expect.objectContaining({ method: 'GET' }));
    expect(useApiKeysDataStore.getState().keys?.map(k => k.id)).toEqual(['key-new', 'key-1']);
    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys/key-new');
    expect(screen.getByRole('navigation', { name: i18n.t('apiKeys.breadcrumbLabel') }).textContent).toContain('Created key');
    expect(screen.getByText(i18n.t('apiKeys.actions.rotate'))).toBeTruthy();
    expect(screen.getByText(i18n.t('apiKeys.configuration.title'))).toBeTruthy();
  });

  it('shows View captured requests anchor only while dump retention is non-off and saved', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'skip lease' }, { status: 500 })));

    renderDetail(savedKey);

    const capturedLink = screen.getByRole('link', { name: i18n.t('apiKeys.actions.viewCapturedRequests') });
    expect(capturedLink.getAttribute('href')).toBe('/dashboard/monitor/requests?key=key-1');

    // Changing retention away from the saved value hides the link until saved.
    const retentionCombo = screen.getByRole('combobox', { name: i18n.t('apiKeys.form.retention') });
    await act(async () => {
      fireEvent.click(retentionCombo);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: '6 hours' }));
    });
    expect(screen.queryByRole('link', { name: i18n.t('apiKeys.actions.viewCapturedRequests') })).toBeNull();
  });

  it('reloads all keys and navigates back to the API keys list after confirming delete in the flyout', async () => {
    useApiKeysDataStore.getState().setSnapshot({ keys: [savedKey], upstreams: [], models: [], error: null });
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/keys/key-1' && init?.method === 'DELETE') return Response.json({ ok: true });
      if (String(input) === '/api/keys' && (!init?.method || init.method === 'GET')) return Response.json([]);
      return Response.json({ error: 'skip lease' }, { status: 500 });
    });
    vi.stubGlobal('fetch', fetch);

    const { router } = renderDetail(savedKey);

    await act(async () => {
      screen.getByRole('button', { name: i18n.t('apiKeys.actions.delete') }).click();
    });
    expect(screen.getByText(i18n.t('apiKeys.delete.title'))).toBeTruthy();

    const buttons = screen.getAllByRole('button', { name: i18n.t('apiKeys.actions.delete') });
    await act(async () => { buttons.at(-1)!.click(); });

    expect(fetch).toHaveBeenCalledWith('/api/keys/key-1', expect.objectContaining({ method: 'DELETE' }));
    expect(fetch).toHaveBeenCalledWith('/api/keys', expect.objectContaining({ method: 'GET' }));
    expect(useApiKeysDataStore.getState().keys).toEqual([]);
    expect(router.state.location.pathname).toBe('/dashboard/services/api-keys');
  });
});
