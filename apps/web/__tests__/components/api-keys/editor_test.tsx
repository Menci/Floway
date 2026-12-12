import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../../src/api/types';
import { KeyDialog } from '../../../src/components/api-keys/editor';
import { OutcomeToastProvider } from '../../../src/components/ui/outcome-toast';
import { i18n } from '../../../src/i18n';
import { renderInApp } from '../../render';
import { resolveClientSettings } from '@floway-dev/protocols/browser';

const apiKey: ApiKey = {
  id: 'empty', name: 'Empty key', key: 'sk-empty', upstream_ids: [],
  created_at: '2026-01-01T00:00:00.000Z', last_used_at: null,
  dump_retention_seconds: null, client_settings: {},
};

afterEach(() => vi.unstubAllGlobals());

describe('API key upstream limits', () => {
  it.each(['create', 'edit'] as const)('saves %s with an empty limit or no limit', async mode => {
    const fetch = vi.fn(async () => Response.json(apiKey));
    vi.stubGlobal('fetch', fetch);
    const onSaved = vi.fn(async () => {});
    renderInApp(<OutcomeToastProvider><KeyDialog
      {...(mode === 'create' ? { mode } : { mode, apiKey })}
      onOpenChange={vi.fn()} onSaved={onSaved} open parentClientSettings={resolveClientSettings({})} upstreams={[]}
    /></OutcomeToastProvider>);
    const toggle = screen.getByRole('switch', { name: i18n.t('apiKeys.upstreamAccess.title') });
    if (mode === 'create') {
      await act(async () => {
        fireEvent.change(screen.getByLabelText(i18n.t('apiKeys.form.name')), { target: { value: 'Empty key' } });
        toggle.click();
      });
    }
    expect(screen.getByText(i18n.t('apiKeys.upstreamAccess.emptyWarning'))).toBeTruthy();
    const save = screen.getByRole('button', { name: i18n.t(mode === 'create' ? 'apiKeys.actions.create' : 'apiKeys.actions.save') });
    await act(async () => { save.click(); });
    expect(onSaved).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenLastCalledWith(mode === 'create' ? '/api/keys' : '/api/keys/empty', expect.objectContaining({
      method: mode === 'create' ? 'POST' : 'PATCH',
      body: expect.stringContaining('"upstream_ids":[]'),
    }));

    await act(async () => { toggle.click(); });
    expect(screen.queryByText(i18n.t('apiKeys.upstreamAccess.emptyWarning'))).toBeNull();
    await act(async () => { save.click(); });
    expect(onSaved).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenLastCalledWith(mode === 'create' ? '/api/keys' : '/api/keys/empty', expect.objectContaining({
      body: expect.stringContaining('"upstream_ids":null'),
    }));
  });

  it('renders retention rows as plain cards without an in-dialog captured requests link', () => {
    renderInApp(<OutcomeToastProvider><KeyDialog
      apiKey={{ ...apiKey, dump_retention_seconds: 3600 }}
      mode="edit"
      onOpenChange={vi.fn()}
      onSaved={vi.fn(async () => {})}
      open
      parentClientSettings={resolveClientSettings({})}
      upstreams={[]}
    /></OutcomeToastProvider>);

    expect(screen.queryByRole('link')).toBeNull();
  });

  it('submits client_settings overrides from the key dialog', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(apiKey));
    vi.stubGlobal('fetch', fetch);
    const onSaved = vi.fn(async () => {});
    renderInApp(<OutcomeToastProvider><KeyDialog
      apiKey={apiKey}
      mode="edit"
      onOpenChange={vi.fn()}
      onSaved={onSaved}
      open
      parentClientSettings={resolveClientSettings({ global: { randomizeUpstreams: true } })}
      upstreams={[]}
    /></OutcomeToastProvider>);

    fireEvent.click(screen.getByRole('combobox', { name: i18n.t('settings.client.randomizeUpstreams.title') }));
    fireEvent.click(await screen.findByRole('option', { name: i18n.t('common.off') }));

    const save = screen.getByRole('button', { name: i18n.t('apiKeys.actions.save') });
    await act(async () => { save.click(); });
    expect(onSaved).toHaveBeenCalledOnce();
    const requestInit = fetch.mock.calls[0]![1];
    expect(JSON.parse(String(requestInit?.body))).toMatchObject({
      client_settings: { randomizeUpstreams: false },
    });
  });
});
