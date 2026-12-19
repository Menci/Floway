import { fireEvent, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../../src/api/types';
import { RequestListPanel } from '../../../src/components/requests/list';
import { i18n } from '../../../src/i18n';
import type { DumpMetadata } from '@floway-dev/gateway-contracts';
import { renderInApp } from '@floway-dev/web-winui/testing';

const apiKey: ApiKey = {
  id: 'key-1',
  name: 'Default Key',
  key: 'floway-test-key-1234',
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  last_used_at: null,
  upstream_ids: null,
  dump_retention_seconds: 3600,
  client_settings: {},
};

const baseRecord: DumpMetadata = {
  id: 'rec-1',
  startedAt: 1000,
  completedAt: 3000,
  method: 'POST',
  path: '/v1/chat/completions',
  status: 200,
  model: 'gpt-4o',
  inputTokens: 10,
  outputTokens: 20,
  requestBytes: 100,
  responseBytes: 200,
  durationMs: 2000,
  ttftMs: null,
  error: null,
  targetApi: 'openaiChatCompletions',
  upstream: null,
};

const renderList = (records: DumpMetadata[]) => renderInApp(
  <MemoryRouter>
    <RequestListPanel
      addressOfRecord={id => `?record=${id}`}
      apiKeys={[apiKey]}
      error={null}
      hasOlder={false}
      onDismissError={vi.fn()}
      onKeyChange={vi.fn()}
      onLoadOlder={vi.fn()}
      onRecordChange={vi.fn()}
      records={records}
      selectedKeyId={apiKey.id}
      selectedRecordId={null}
    />
  </MemoryRouter>,
);

describe('RequestListPanel presentation', () => {
  it('renders localized upstream and gateway errors without question marks', () => {
    renderList([
      { ...baseRecord, id: 'rec-up-null', status: null, error: { kind: 'upstream' } },
      { ...baseRecord, id: 'rec-gw-zero', status: 0, error: { kind: 'gateway' } },
      { ...baseRecord, id: 'rec-up-502', status: 502, error: { kind: 'upstream' } },
    ]);

    expect(screen.getByText(i18n.t('requests.errors.upstream'))).toBeTruthy();
    expect(screen.getByText(i18n.t('requests.errors.gateway'))).toBeTruthy();
    expect(screen.getByText(i18n.t('requests.errors.upstreamWithStatus', { status: '502' }))).toBeTruthy();
    expect(screen.queryByText(/\?\?\?/)).toBeNull();
  });

  it('does not attach a raw kind and id tooltip to the upstream badge', () => {
    renderList([
      {
        ...baseRecord,
        upstream: { id: 'up-chatgpt-1', name: 'ChatGPT Prod', kind: 'chatgpt', hue: 120 },
      },
    ]);

    const badge = screen.getByText('ChatGPT Prod');
    fireEvent.mouseOver(badge);
    fireEvent.focus(badge);
    expect(screen.queryByText('chatgpt, up-chatgpt-1')).toBeNull();
  });

  it('lists API key selector options sorted by name', () => {
    const keys: ApiKey[] = [
      { ...apiKey, id: 'k1', name: 'Zulu', key: 'sk-0001' },
      { ...apiKey, id: 'k2', name: 'key-10', key: 'sk-0002' },
      { ...apiKey, id: 'k3', name: 'alpha', key: 'sk-0003' },
      { ...apiKey, id: 'k4', name: 'Key-2', key: 'sk-0004' },
    ];
    renderInApp(
      <MemoryRouter>
        <RequestListPanel
          addressOfRecord={id => `?record=${id}`}
          apiKeys={keys}
          error={null}
          hasOlder={false}
          onDismissError={vi.fn()}
          onKeyChange={vi.fn()}
          onLoadOlder={vi.fn()}
          onRecordChange={vi.fn()}
          records={[]}
          selectedKeyId="k3"
          selectedRecordId={null}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('combobox', { name: i18n.t('requests.apiKey') }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'alpha (0003)',
      'Key-2 (0004)',
      'key-10 (0002)',
      'Zulu (0001)',
    ]);
  });
});
