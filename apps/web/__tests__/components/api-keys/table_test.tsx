import { act, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

import type { ApiKey } from '../../../src/api/types';
import { KeysTable } from '../../../src/components/api-keys/table';
import { i18n } from '../../../src/i18n';
import { stubMatchMedia } from '../../match-media-stub';
import { renderInApp } from '../../render';

// Selecting a key is what the Agent Setup card below the table reads, so it is
// a deliberate act and not a side effect of reaching a row. Fluent raises the
// selection from a click anywhere in a selectable row, and a command button
// sits inside one, so editing, rotating, deleting or copying a key used to
// select it on the way.
const keys: ApiKey[] = [
  { id: 'first', name: 'First key', key: 'sk-first', upstream_ids: null, created_at: '2026-01-01T00:00:00.000Z', last_used_at: null, dump_retention_seconds: null, client_settings: {} },
  { id: 'second', name: 'Second key', key: 'sk-second', upstream_ids: null, created_at: '2026-01-02T00:00:00.000Z', last_used_at: null, dump_retention_seconds: 3600, client_settings: { randomizeUpstreams: true } },
];

const clipboard = { copy: vi.fn(), outcomeFor: () => 'idle' as const };

const renderTable = (onSelect: (id: string) => void) => renderInApp(
  <MemoryRouter>
    <KeysTable
      clipboard={clipboard}
      disabled={false}
      keys={keys}
      onDelete={vi.fn()}
      onEdit={vi.fn()}
      onRotate={vi.fn()}
      onSelect={onSelect}
      selectedKeyId=""
      upstreams={[]}
    />
  </MemoryRouter>,
);

const clickButton = async (view: ReturnType<typeof renderTable>, name: string) => {
  const button = view.getAllByRole('button', { name }).at(-1);
  await act(async () => { button?.click(); });
};

describe('API keys table selection', () => {
  it('does not select the row a command was run from', async () => {
    const onSelect = vi.fn();
    const view = renderTable(onSelect);

    for (const label of ['actions.editNamed', 'actions.rotateNamed', 'actions.deleteNamed'] as const) {
      await clickButton(view, i18n.t(`apiKeys.${label}`, { name: 'Second key' }));
    }
    await clickButton(view, i18n.t('apiKeys.actions.copy'));

    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shows View captured requests only on keys with dump retention enabled', async () => {
    const onSelect = vi.fn();
    const view = renderTable(onSelect);
    const [, firstRow, secondRow] = view.getAllByRole('row');

    expect(within(firstRow!).queryByRole('link')).toBeNull();
    const capturedLink = within(secondRow!).getByRole('link', {
      name: i18n.t('apiKeys.actions.viewCapturedRequestsNamed', { name: 'Second key' }),
    });
    expect(capturedLink.getAttribute('href')).toBe('/dashboard/monitor/requests?key=second');

    await act(async () => { capturedLink.click(); });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('omits the upstream order column from the table', () => {
    const view = renderTable(vi.fn());
    const headers = view.getAllByRole('columnheader').map(cell => cell.textContent);
    expect(headers).not.toContain('Upstream order');
  });

  // The same table below the width where it becomes a list of rows, whose
  // commands are a menu rather than a strip of buttons. A menu popover is
  // portalled out of the row in the DOM but stays a React child of its trigger,
  // so a click on an item still reaches the row through React's own tree.
  describe('narrow', () => {
    stubMatchMedia(query => query === '(max-width: 760px)');

    it('does not select the row a menu command was run from', async () => {
      const onSelect = vi.fn();
      const view = renderTable(onSelect);

      await clickButton(view, i18n.t('apiKeys.table.actions'));
      await act(async () => { view.getByRole('menuitem', { name: i18n.t('apiKeys.actions.edit') }).click(); });

      expect(onSelect).not.toHaveBeenCalled();
    });

    it('includes View captured requests in the row menu only when dump retention is enabled', async () => {
      const onSelect = vi.fn();
      const view = renderTable(onSelect);
      const triggers = view.getAllByRole('button', { name: i18n.t('apiKeys.table.actions') });

      await act(async () => { triggers[0]?.click(); });
      expect(view.queryByRole('menuitem', { name: i18n.t('apiKeys.actions.viewCapturedRequests') })).toBeNull();
      await act(async () => { triggers[0]?.click(); });

      await act(async () => { triggers[1]?.click(); });
      const capturedItem = view.getByRole('menuitem', { name: i18n.t('apiKeys.actions.viewCapturedRequests') });
      expect(capturedItem.querySelector('a')?.getAttribute('href')).toBe('/dashboard/monitor/requests?key=second');
      await act(async () => { capturedItem.click(); });
      expect(onSelect).not.toHaveBeenCalled();
    });
  });
});
