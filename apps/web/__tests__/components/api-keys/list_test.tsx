import { act, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiKey, UpstreamOption } from '../../../src/api/types';
import { ApiKeysList } from '../../../src/components/api-keys/list';
import { useApiKeysVariants } from '../../../src/components/api-keys/variants';
import { i18n } from '../../../src/i18n';
import { renderInApp } from '../../render';

const upstreams: UpstreamOption[] = [
  { id: 'u1', name: 'OpenAI', kind: 'custom', enabled: true, hue: 120, modelCount: 4 },
  { id: 'u2', name: 'Anthropic', kind: 'claude-code', enabled: true, hue: 30, modelCount: 3 },
  { id: 'u3', name: 'Copilot', kind: 'copilot', enabled: true, hue: 210, modelCount: 5 },
  { id: 'u4', name: 'Vertex', kind: 'vertex', enabled: true, hue: 180, modelCount: 2 },
  { id: 'u5', name: 'Azure', kind: 'azure', enabled: true, hue: 220, modelCount: 2 },
];

const keys: ApiKey[] = [
  {
    id: 'k-all',
    name: 'All Key',
    key: 'sk-all',
    enabled: true,
    created_at: '2026-01-01T00:00:00.000Z',
    last_used_at: null,
    upstream_ids: null,
    randomize_upstreams: false,
    dump_retention_seconds: null,
    responses_retention_seconds: 0,
  },
  {
    id: 'k-many',
    name: 'Restricted Key',
    key: 'sk-many',
    enabled: false,
    created_at: '2026-01-02T00:00:00.000Z',
    last_used_at: null,
    upstream_ids: ['u1', 'u2', 'u3', 'u4', 'u5'],
    randomize_upstreams: true,
    dump_retention_seconds: 3600,
    responses_retention_seconds: 0,
  },
];

const clipboard = { copy: vi.fn(), outcomeFor: () => 'idle' as const };

afterEach(() => {
  useApiKeysVariants.getState().reset();
  vi.clearAllMocks();
});

describe('API keys card list', () => {
  it('places the New API key card above keys and formats upstream summaries', () => {
    renderInApp(
      <MemoryRouter>
        <ApiKeysList
          busyIds={new Set()}
          clipboard={clipboard}
          keys={keys}
          onDelete={vi.fn(async () => null)}
          onToggleEnabled={vi.fn(async () => {})}
          upstreams={upstreams}
        />
      </MemoryRouter>,
    );

    const links = screen.getAllByRole('link');
    expect(links[0]!.getAttribute('href')).toBe('/dashboard/services/api-keys/new');
    expect(screen.getByText('All')).toBeTruthy();
    expect(screen.getByText('OpenAI, Anthropic and 3 more')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'All Key' }).getAttribute('href')).toBe('/dashboard/services/api-keys/k-all');
    expect(screen.getByRole('link', { name: 'Restricted Key' }).getAttribute('href')).toBe('/dashboard/services/api-keys/k-many');
  });

  it('copies a key and confirms delete via flyout from the overflow menu', async () => {
    const onDelete = vi.fn(async () => null);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });

    try {
      renderInApp(
        <MemoryRouter>
          <ApiKeysList
            busyIds={new Set()}
            clipboard={clipboard}
            keys={[keys[0]!]}
            onDelete={onDelete}
            onToggleEnabled={vi.fn(async () => {})}
            upstreams={upstreams}
          />
        </MemoryRouter>,
      );

      const more = screen.getByRole('button', { name: i18n.t('apiKeys.list.actionsNamed', { name: 'All Key' }) });
      await act(async () => { more.click(); });
      await act(async () => { screen.getByRole('menuitem', { name: i18n.t('apiKeys.actions.copy') }).click(); });
      expect(clipboard.copy).toHaveBeenCalledWith('sk-all', 'key-k-all');

      await act(async () => { more.click(); });
      await act(async () => { screen.getByRole('menuitem', { name: i18n.t('apiKeys.actions.delete') }).click(); });
      expect(screen.getByText(i18n.t('apiKeys.delete.title'))).toBeTruthy();

      await act(async () => { screen.getByRole('button', { name: i18n.t('apiKeys.actions.delete') }).click(); });
      expect(onDelete).toHaveBeenCalledWith(keys[0]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders an empty state below New API key when no keys exist', () => {
    renderInApp(
      <MemoryRouter>
        <ApiKeysList
          busyIds={new Set()}
          clipboard={clipboard}
          keys={[]}
          onDelete={vi.fn(async () => null)}
          onToggleEnabled={vi.fn(async () => {})}
          upstreams={upstreams}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: i18n.t('apiKeys.newItem.title') })).toBeTruthy();
    expect(screen.getByText(i18n.t('apiKeys.emptyTitle'))).toBeTruthy();
  });
});
