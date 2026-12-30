import { describe, expect, it } from 'vitest';

import { BACKUP_FILE_VERSION, parseBackupFile } from '../../../src/components/backup-restore/file';

const data = {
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
  performanceIncluded: false,
  searchConfig: null,
  siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
  singleSignOn: null,
  clientSettings: [],
};

const backup = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  version: BACKUP_FILE_VERSION,
  exportedAt: '2026-07-28T00:00:00.000Z',
  data,
  ...overrides,
});

describe('backup file validation', () => {
  it('classifies invalid JSON as invalidJson', () => {
    expect(parseBackupFile('{not valid json')).toEqual({ ok: false, kind: 'invalidJson' });
  });

  it('classifies mismatched numeric backup versions as unsupportedVersion', () => {
    expect(parseBackupFile(backup({ version: BACKUP_FILE_VERSION - 1 }))).toEqual({
      ok: false,
      kind: 'unsupportedVersion',
      found: BACKUP_FILE_VERSION - 1,
      expected: BACKUP_FILE_VERSION,
    });
  });

  it('rejects unknown fields instead of stripping them', () => {
    expect(parseBackupFile(backup({ typo: true }))).toEqual({ ok: false, kind: 'invalidStructure' });
    expect(parseBackupFile(backup({ data: { ...data, typo: [] } }))).toEqual({
      ok: false,
      kind: 'invalidStructure',
      details: 'data',
    });
  });

  it('preserves quota rules and usage settlements alongside client settings', () => {
    const withQuotas = {
      ...data,
      userQuotas: [{ id: 'quota' }],
      usageSettlements: [{ id: 'settlement' }],
      clientSettings: [{ id: 'settings' }],
    };
    expect(parseBackupFile(backup({ data: withQuotas }))).toMatchObject({ ok: true, payload: { data: withQuotas } });
    expect(parseBackupFile(backup())).toMatchObject({ ok: true, payload: { data } });
  });

  it('keeps performance presence synchronized with its flag', () => {
    expect(parseBackupFile(backup({ data: { ...data, performance: [] } }))).toEqual({
      ok: false,
      kind: 'invalidStructure',
      details: 'data.performance',
    });
    expect(parseBackupFile(backup({ data: { ...data, performanceIncluded: true } }))).toEqual({
      ok: false,
      kind: 'invalidStructure',
      details: 'data.performance',
    });
    expect(parseBackupFile(backup({ data: { ...data, performanceIncluded: true, performance: [] } })).ok).toBe(true);
  });
});
