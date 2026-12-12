import { describe, expect, it } from 'vitest';

import { BACKUP_FILE_VERSION, parseBackupFile } from '../../../src/components/backup-restore/file';

const data = {
  users: [],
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
  siteSettings: { siteName: null, codexAutoReviewFallbacks: [] },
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
    expect(parseBackupFile(backup({ version: BACKUP_FILE_VERSION + 1 }))).toEqual({
      ok: false,
      kind: 'unsupportedVersion',
      found: BACKUP_FILE_VERSION + 1,
      expected: '28, 29',
    });
  });

  it('accepts v28 and validates the rules in v29', () => {
    const legacy = { ...data, siteSettings: { siteName: null } };
    expect(parseBackupFile(backup({ version: 28, data: legacy })).ok).toBe(true);
    expect(parseBackupFile(backup({ data: legacy })).ok).toBe(false);
    const rules = (codexAutoReviewFallbacks: string[]) => backup({ data: { ...data, siteSettings: { siteName: null, codexAutoReviewFallbacks } } });
    expect(parseBackupFile(rules(['team/review-.*', 'codex-auto-review'])).ok).toBe(true);
    expect(parseBackupFile(rules(['(']))).toEqual({ ok: false, kind: 'invalidStructure', details: 'data.siteSettings.codexAutoReviewFallbacks.0' });
  });

  it('rejects unknown fields instead of stripping them', () => {
    expect(parseBackupFile(backup({ typo: true }))).toEqual({ ok: false, kind: 'invalidStructure' });
    expect(parseBackupFile(backup({ data: { ...data, typo: [] } }))).toEqual({
      ok: false,
      kind: 'invalidStructure',
      details: 'data',
    });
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
