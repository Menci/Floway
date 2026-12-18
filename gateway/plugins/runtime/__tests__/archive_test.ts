import { strToU8, zipSync } from 'fflate';
import { describe, expect, test } from 'vitest';

import { unpackAndAuditPluginArchive } from '../src/archive.ts';
import { HOST_CONTRACT_EPOCH, PLUGIN_MANIFEST_SCHEMA_VERSION } from '@floway-dev/gateway-plugins-shared';
import { sha256Hex } from '@floway-dev/platform';

const buildManifest = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: 'acme-plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  hostCompat: {
    hostContractEpoch: HOST_CONTRACT_EPOCH,
  },
  contributions: {
    upstreams: [{ kind: 'acme', displayName: 'Acme' }],
  },
  server: { entry: 'server/index.mjs' },
  web: {
    entry: 'web/index.mjs',
    styles: ['web/styles.css'],
    locales: { en: 'web/locales/en.json' },
  },
  ...overrides,
});

const packZip = (files: Record<string, string | Uint8Array>): Uint8Array => {
  const input: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    input[path] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(input);
};

const VALID_SERVER_SOURCE = `
export default (__flowayImport) => {
  const { Hono } = __flowayImport('hono');
  return {
    setup(ctx) {
      void Hono;
      void ctx;
    },
  };
};
`;

const VALID_WEB_SOURCE = `
const helper = () => 'ok';
export { helper };
export default (__flowayImport) => {
  const React = __flowayImport('react');
  return { setup() { void React; } };
};
`;

describe('unpackAndAuditPluginArchive', () => {
  test('unpacks a valid .flwplg archive, computes sha256, and skips safe directory entries', async () => {
    const bytes = packZip({
      'server/': new Uint8Array(0),
      'web/': new Uint8Array(0),
      'manifest.json': JSON.stringify(buildManifest()),
      'server/index.mjs': VALID_SERVER_SOURCE,
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/styles.css': '.acme { color: red; }',
      'web/locales/en.json': JSON.stringify({ title: 'Acme' }),
    });

    const result = await unpackAndAuditPluginArchive(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.archive.sha256).toBe(await sha256Hex(bytes));
    expect(result.archive.manifest.id).toBe('acme-plugin');
    expect(result.archive.serverSource).toBe(VALID_SERVER_SOURCE);
    expect(result.archive.entries.has('server/index.mjs')).toBe(true);
    expect(result.archive.entries.has('web/styles.css')).toBe(true);
    expect(result.archive.entries.has('server/')).toBe(false);
  });

  test('rejects invalid ZIP bytes and unsafe archive entry paths', async () => {
    const corrupt = await unpackAndAuditPluginArchive(strToU8('not-a-zip'));
    expect(corrupt.ok).toBe(false);

    const traversal = await unpackAndAuditPluginArchive(packZip({
      '../escape.mjs': 'export default () => ({});',
      'manifest.json': JSON.stringify(buildManifest()),
    }));
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.error).toContain('Invalid archive entry path');

    const windowsSep = await unpackAndAuditPluginArchive(packZip({
      'server\\index.mjs': VALID_SERVER_SOURCE,
      'manifest.json': JSON.stringify(buildManifest()),
    }));
    expect(windowsSep.ok).toBe(false);
  });

  test('reports UNSUPPORTED_MANIFEST_SCHEMA when schemaVersion mismatches host', async () => {
    const bytes = packZip({
      'manifest.json': JSON.stringify(buildManifest({ schemaVersion: 99 })),
      'server/index.mjs': VALID_SERVER_SOURCE,
    });

    const result = await unpackAndAuditPluginArchive(bytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.code).toBe('UNSUPPORTED_MANIFEST_SCHEMA');
    expect(result.rawIdentity?.id).toBe('acme-plugin');
  });

  test('rejects archives missing declared entry, style, or locale files', async () => {
    const missingStyle = await unpackAndAuditPluginArchive(packZip({
      'manifest.json': JSON.stringify(buildManifest()),
      'server/index.mjs': VALID_SERVER_SOURCE,
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/locales/en.json': '{}',
    }));
    expect(missingStyle.ok).toBe(false);
    if (!missingStyle.ok) expect(missingStyle.error).toContain('web/styles.css');

    const missingServer = await unpackAndAuditPluginArchive(packZip({
      'manifest.json': JSON.stringify(buildManifest()),
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/styles.css': '',
      'web/locales/en.json': '{}',
    }));
    expect(missingServer.ok).toBe(false);
    if (!missingServer.ok) expect(missingServer.error).toContain('server/index.mjs');
  });

  test('rejects static imports, re-exports with source, and dynamic import() across server and web entries', async () => {
    const cases: Array<{ readonly label: string; readonly server?: string; readonly web?: string; readonly expectedSide: 'server' | 'web' }> = [
      {
        label: 'ImportDeclaration in server',
        server: `import fs from 'node:fs';\nexport default () => ({ setup() { void fs; } });`,
        expectedSide: 'server',
      },
      {
        label: 'ExportAllDeclaration in server',
        server: `export * from 'node:path';\nexport default () => ({ setup() {} });`,
        expectedSide: 'server',
      },
      {
        label: 'ExportNamedDeclaration with source in web',
        web: `export { useState } from 'react';\nexport default () => ({ setup() {} });`,
        expectedSide: 'web',
      },
      {
        label: 'nested literal ImportExpression in server',
        server: `export default () => ({ async setup() { await import('node:child_process'); } });`,
        expectedSide: 'server',
      },
      {
        label: 'dynamic expression ImportExpression in web',
        web: `export default () => ({ setup() { const m = 'react'; return import(m); } });`,
        expectedSide: 'web',
      },
    ];

    for (const testCase of cases) {
      const bytes = packZip({
        'manifest.json': JSON.stringify(buildManifest()),
        'server/index.mjs': testCase.server ?? VALID_SERVER_SOURCE,
        'web/index.mjs': testCase.web ?? VALID_WEB_SOURCE,
        'web/styles.css': '',
        'web/locales/en.json': '{}',
      });

      const result = await unpackAndAuditPluginArchive(bytes);
      expect(result.ok, testCase.label).toBe(false);
      if (result.ok) continue;
      expect(result.diagnostics.some(d => d.code === 'DISALLOWED_IMPORT' && d.side === testCase.expectedSide), testCase.label).toBe(true);
    }
  });
});
