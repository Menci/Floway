import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BACKUP_FILE_VERSION } from '../../src/components/backup-restore/file';
import { i18n } from '../../src/i18n';
import DashboardAdminBackupRestore from '../../src/routes/dashboard-admin-backup-restore';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const validBackup = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  version: BACKUP_FILE_VERSION,
  exportedAt: '2026-07-28T00:00:00.000Z',
  data: {
    users: [{ id: 1 }],
    externalIdentities: [],
    passkeys: [],
    userPreferences: [],
    groups: [],
    accessRecords: [],
    apiKeys: [],
    upstreams: [],
    proxies: [],
    usage: [],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: null,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: null,
    clientSettings: [],
  },
  ...overrides,
});

const renderPage = () => renderInApp(
  <OutcomeToastProvider>
    <DashboardAdminBackupRestore />
  </OutcomeToastProvider>,
);

const selectBackupFile = (content: string, name = 'backup.json') => {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File([content], name, { type: 'application/json' });
  fireEvent.change(input, { target: { files: [file] } });
};

afterEach(() => vi.unstubAllGlobals());

describe('backup and restore operation surfaces', () => {
  it('renders export and import directly on the page with no disabled import CTA before a file is loaded', () => {
    const { container } = renderPage();
    expect(container.querySelector('.fui-Card')).toBeNull();
    expect(screen.getByRole('heading', { level: 4, name: i18n.t('backupRestore.export.heading') })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 4, name: i18n.t('backupRestore.import.heading') })).toBeTruthy();
    expect(screen.getByRole('button', { name: i18n.t('backupRestore.export.button') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: i18n.t('backupRestore.import.button') })).toBeNull();
  });

  it('shows localized structured errors for invalid JSON, unsupported versions, and invalid structure', async () => {
    renderPage();

    selectBackupFile('{bad json');
    expect(await screen.findByText(i18n.t('backupRestore.import.errorInvalidJson'))).toBeTruthy();

    selectBackupFile(validBackup({ version: BACKUP_FILE_VERSION - 1 }));
    expect(await screen.findByText(i18n.t('backupRestore.import.errorUnsupportedVersion', {
      found: String(BACKUP_FILE_VERSION - 1),
      expected: String(BACKUP_FILE_VERSION),
    }))).toBeTruthy();

    selectBackupFile(validBackup({
      data: {
        users: [],
        externalIdentities: [],
        passkeys: [],
        userPreferences: [],
        groups: [],
        accessRecords: [],
        apiKeys: [],
        upstreams: [],
        proxies: [],
        usage: [],
        searchUsage: [],
        upstreamMetrics: [],
        performance: [],
        performanceIncluded: false,
        searchConfig: null,
        siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
        singleSignOn: null,
        clientSettings: [],
      },
    }));
    expect(await screen.findByText(i18n.t('backupRestore.import.errorInvalidStructure'))).toBeTruthy();
    expect(screen.getByText('data.performance')).toBeTruthy();
  });

  it('reveals summary, 8-counter preview, flush warning, and import CTA once a valid backup is loaded', async () => {
    const fetch = vi.fn(async () => Response.json({
      imported: {
        users: 1,
        apiKeys: 0,
        upstreams: 0,
        proxies: 0,
        usage: 0,
        searchUsage: 0,
        upstreamMetrics: 0,
        performance: 0,
      },
    }));
    vi.stubGlobal('fetch', fetch);
    renderPage();

    selectBackupFile(validBackup(), 'floway-export-2026-07-28.json');

    await waitFor(() => expect(screen.getByRole('button', { name: i18n.t('backupRestore.import.button') })).toBeTruthy());
    expect(screen.getByText(/floway-export-2026-07-28\.json/)).toBeTruthy();
    expect(document.querySelectorAll('dl dt')).toHaveLength(8);
    expect(screen.queryByText(i18n.t('backupRestore.import.replaceWarning'))).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: i18n.t('backupRestore.import.replace') }));
    expect(screen.getByText(i18n.t('backupRestore.import.replaceWarning'))).toBeTruthy();
  });
});
