import { describe, expect, test } from 'vitest';

import {
  buildStoredReport,
  parsePersistedDiagnostics,
  parseStoredManifest,
} from '../src/report.ts';
import {
  HOST_COMPAT_TABLE,
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginDiagnosticItem,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';
import type { StoredPluginRecord } from '@floway-dev/gateway-repo';

const makeManifest = (overrides: Partial<PluginManifest> = {}): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: 'acme-plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  hostCompat: {
    hostContractEpoch: HOST_CONTRACT_EPOCH,
  },
  contributions: {
    upstreams: [{ kind: 'acme-plugin:acme', displayName: 'Acme' }],
  },
  server: { entry: 'server/index.mjs' },
  web: { entry: 'web/index.mjs' },
  ...overrides,
});

const makeStoredRecord = (overrides: Partial<StoredPluginRecord> = {}): StoredPluginRecord => ({
  id: 'acme-plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  sha256: 'a'.repeat(64),
  archiveKey: `plugins/acme-plugin/${'a'.repeat(64)}.flwplg`,
  manifestJson: JSON.stringify(makeManifest()),
  enabled: true,
  archiveIncompatible: false,
  archiveDiagnosticsJson: null,
  serverStatus: null,
  serverDiagnosticsJson: null,
  serverCompatFingerprint: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

describe('plugin report helpers', () => {
  test('parseStoredManifest throws SyntaxError on corrupt JSON and returns UNSUPPORTED_MANIFEST_SCHEMA for incompatible schema versions or shapes', () => {
    expect(() => parseStoredManifest('{corrupt')).toThrow(SyntaxError);

    const unsupportedVersion = parseStoredManifest(JSON.stringify({
      ...makeManifest(),
      schemaVersion: 1,
    }));
    expect(unsupportedVersion.manifest).toBeNull();
    expect(unsupportedVersion.diagnostics).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
      }),
    ]);

    const incompatibleShape = parseStoredManifest(JSON.stringify({
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: 'acme-plugin',
    }));
    expect(incompatibleShape.manifest).toBeNull();
    expect(incompatibleShape.diagnostics).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
      }),
    ]);
  });

  test('parsePersistedDiagnostics returns [] for null, parses valid arrays, and throws on corrupt JSON or invalid shapes', () => {
    expect(parsePersistedDiagnostics(null)).toEqual([]);

    const valid: readonly PluginDiagnosticItem[] = [{
      side: 'server',
      severity: 'error',
      code: 'DISALLOWED_IMPORT',
      message: 'Disallowed import',
      packageName: 'node:fs',
      detail: 'server/index.mjs',
    }];
    expect(parsePersistedDiagnostics(JSON.stringify(valid))).toEqual(valid);

    expect(() => parsePersistedDiagnostics('{corrupt')).toThrow(SyntaxError);
    expect(() => parsePersistedDiagnostics(JSON.stringify({ side: 'server' }))).toThrow(
      /must be an array of valid PluginDiagnosticItem/,
    );
    expect(() => parsePersistedDiagnostics(JSON.stringify([{ side: 'invalid' }]))).toThrow(
      /must be an array of valid PluginDiagnosticItem/,
    );
  });

  test('buildStoredReport uses explicit archiveIncompatible and archiveDiagnosticsJson instead of serverStatus/fingerprint sentinel', () => {
    const archiveDiag: PluginDiagnosticItem = {
      side: 'server',
      severity: 'error',
      code: 'DISALLOWED_IMPORT',
      message: 'Disallowed static import',
      packageName: 'node:fs',
      detail: 'server/index.mjs',
    };

    // Explicit archive-incompatible record with valid manifest merges live host-compat + archiveDiagnosticsJson.
    const archiveIncompatRecord = makeStoredRecord({
      archiveIncompatible: true,
      archiveDiagnosticsJson: JSON.stringify([archiveDiag]),
      serverStatus: null,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
    });
    const archiveIncompatReport = buildStoredReport(
      archiveIncompatRecord,
      HOST_COMPAT_TABLE,
      [],
      parseStoredManifest(archiveIncompatRecord.manifestJson),
    );
    expect(archiveIncompatReport.status).toBe('incompatible');
    expect(archiveIncompatReport.serverStatus).toBe('incompatible');
    expect(archiveIncompatReport.webStatus).toBe('incompatible');
    expect(archiveIncompatReport.diagnostics).toContainEqual(archiveDiag);

    // Unsupported manifest schema reads archiveDiagnosticsJson, or falls back to parsed diagnostics when empty.
    const schemaDiag: PluginDiagnosticItem = {
      side: 'server',
      severity: 'error',
      code: 'UNSUPPORTED_MANIFEST_SCHEMA',
      message: 'Persisted unsupported schema diagnostic',
    };
    const unsupportedWithPersistedRecord = makeStoredRecord({
      manifestJson: JSON.stringify({ ...makeManifest(), schemaVersion: 99 }),
      archiveIncompatible: true,
      archiveDiagnosticsJson: JSON.stringify([schemaDiag]),
    });
    const unsupportedWithPersisted = buildStoredReport(
      unsupportedWithPersistedRecord,
      HOST_COMPAT_TABLE,
      [],
      parseStoredManifest(unsupportedWithPersistedRecord.manifestJson),
    );
    expect(unsupportedWithPersisted.manifest).toBeNull();
    expect(unsupportedWithPersisted.diagnostics).toEqual([schemaDiag]);

    const unsupportedWithoutPersistedRecord = makeStoredRecord({
      manifestJson: JSON.stringify({ ...makeManifest(), schemaVersion: 99 }),
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
    });
    const unsupportedWithoutPersisted = buildStoredReport(
      unsupportedWithoutPersistedRecord,
      HOST_COMPAT_TABLE,
      [],
      parseStoredManifest(unsupportedWithoutPersistedRecord.manifestJson),
    );
    expect(unsupportedWithoutPersisted.manifest).toBeNull();
    expect(unsupportedWithoutPersisted.diagnostics).toEqual([
      expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_SCHEMA' }),
    ]);

    // Legacy sentinel shape (serverStatus='incompatible' with null fingerprint) with archiveIncompatible=false
    // is reconciled as a normal server evaluation (standby), not treated as archive-level incompatible.
    const nonArchiveRecord = makeStoredRecord({
      archiveIncompatible: false,
      archiveDiagnosticsJson: null,
      serverStatus: 'incompatible',
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
    });
    const nonArchiveReport = buildStoredReport(
      nonArchiveRecord,
      HOST_COMPAT_TABLE,
      [],
      parseStoredManifest(nonArchiveRecord.manifestJson),
    );
    expect(nonArchiveReport.serverStatus).toBe('standby');
    expect(nonArchiveReport.webStatus).toBe('compatible');
    expect(nonArchiveReport.status).toBe('active');
  });
});
