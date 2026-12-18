import { strToU8, zipSync } from 'fflate';
import { describe, expect, test } from 'vitest';

import {
  auditEntryModuleSource,
  scanPluginEntryModule,
  unpackAndAuditPluginArchive,
} from '../src/archive.ts';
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
    async setup(ctx) {
      await Promise.resolve();
      void Hono;
      void ctx;
    },
  };
};
`;

const VALID_WEB_SOURCE = `
const helper = async () => await Promise.resolve('ok');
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

  test('rejects invalid ZIP bytes, unsafe archive paths, and invalid UTF-8 entries', async () => {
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

    const invalidUtf8 = await unpackAndAuditPluginArchive(packZip({
      'manifest.json': JSON.stringify(buildManifest()),
      'server/index.mjs': new Uint8Array([0xff, 0xfe]),
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/styles.css': '',
      'web/locales/en.json': '{}',
    }));
    expect(invalidUtf8.ok).toBe(false);
    if (!invalidUtf8.ok) {
      expect(invalidUtf8.error).toContain('not valid UTF-8');
      expect(invalidUtf8.diagnostics).toEqual([]);
    }
  });

  test('reports UNSUPPORTED_MANIFEST_SCHEMA with rawManifestJson and validated rawIdentity only when valid', async () => {
    const rawManifestText = JSON.stringify(buildManifest({ schemaVersion: 99 }));
    const validIdentityBytes = packZip({
      'manifest.json': rawManifestText,
      'server/index.mjs': VALID_SERVER_SOURCE,
    });

    const result = await unpackAndAuditPluginArchive(validIdentityBytes);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.code).toBe('UNSUPPORTED_MANIFEST_SCHEMA');
    expect(result.rawIdentity).toEqual({
      id: 'acme-plugin',
      name: 'Acme Plugin',
      version: '1.0.0',
    });
    expect(result.rawManifestJson).toBe(rawManifestText);

    const invalidIdentityBytes = packZip({
      'manifest.json': JSON.stringify(buildManifest({ schemaVersion: 99, id: 'INVALID ID!' })),
    });
    const badIdResult = await unpackAndAuditPluginArchive(invalidIdentityBytes);
    expect(badIdResult.ok).toBe(false);
    if (!badIdResult.ok) {
      expect(badIdResult.rawIdentity).toBeNull();
    }
  });

  test('rejects archives missing declared entry, style, or locale files and audits invalid web locales', async () => {
    const missingStyle = await unpackAndAuditPluginArchive(packZip({
      'manifest.json': JSON.stringify(buildManifest()),
      'server/index.mjs': VALID_SERVER_SOURCE,
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/locales/en.json': '{}',
    }));
    expect(missingStyle.ok).toBe(false);
    if (!missingStyle.ok) {
      expect(missingStyle.error).toContain('web/styles.css');
      expect(missingStyle.diagnostics).toEqual([]);
    }

    const badLocaleJson = await unpackAndAuditPluginArchive(packZip({
      'manifest.json': JSON.stringify(buildManifest()),
      'server/index.mjs': VALID_SERVER_SOURCE,
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/styles.css': '',
      'web/locales/en.json': 'not-json',
    }));
    expect(badLocaleJson.ok).toBe(false);
    if (!badLocaleJson.ok) {
      expect(badLocaleJson.diagnostics).toContainEqual(expect.objectContaining({
        side: 'web',
        code: 'LOAD_THROW',
        detail: 'web/locales/en.json',
      }));
    }

    const arrayLocaleJson = await unpackAndAuditPluginArchive(packZip({
      'manifest.json': JSON.stringify(buildManifest()),
      'server/index.mjs': VALID_SERVER_SOURCE,
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/styles.css': '',
      'web/locales/en.json': '["not", "an", "object"]',
    }));
    expect(arrayLocaleJson.ok).toBe(false);
    if (!arrayLocaleJson.ok) {
      expect(arrayLocaleJson.diagnostics).toContainEqual(expect.objectContaining({
        side: 'web',
        code: 'LOAD_THROW',
        detail: 'web/locales/en.json',
      }));
    }

    const invalidUtf8Locale = await unpackAndAuditPluginArchive(packZip({
      'manifest.json': JSON.stringify(buildManifest()),
      'server/index.mjs': VALID_SERVER_SOURCE,
      'web/index.mjs': VALID_WEB_SOURCE,
      'web/styles.css': '',
      'web/locales/en.json': new Uint8Array([0xc3, 0x28]),
    }));
    expect(invalidUtf8Locale.ok).toBe(false);
    if (!invalidUtf8Locale.ok) {
      expect(invalidUtf8Locale.diagnostics).toContainEqual(expect.objectContaining({
        side: 'web',
        code: 'LOAD_THROW',
        detail: 'web/locales/en.json',
      }));
    }
  });

  test('rejects static imports, re-exports with source, dynamic import(), top-level await, and missing default factory', async () => {
    const cases: Array<{
      readonly label: string;
      readonly server?: string;
      readonly web?: string;
      readonly expectedSide: 'server' | 'web';
      readonly expectedCode: 'DISALLOWED_IMPORT' | 'LOAD_THROW';
      readonly expectedMessage?: string;
    }> = [
      {
        label: 'ImportDeclaration in server',
        server: `import fs from 'node:fs';\nexport default () => ({ setup() { void fs; } });`,
        expectedSide: 'server',
        expectedCode: 'DISALLOWED_IMPORT',
      },
      {
        label: 'ExportAllDeclaration in server',
        server: `export * from 'node:path';\nexport default () => ({ setup() {} });`,
        expectedSide: 'server',
        expectedCode: 'DISALLOWED_IMPORT',
      },
      {
        label: 'ExportNamedDeclaration with source in web',
        web: `export { useState } from 'react';\nexport default () => ({ setup() {} });`,
        expectedSide: 'web',
        expectedCode: 'DISALLOWED_IMPORT',
      },
      {
        label: 'nested literal ImportExpression in server',
        server: `export default () => ({ async setup() { await import('node:child_process'); } });`,
        expectedSide: 'server',
        expectedCode: 'DISALLOWED_IMPORT',
      },
      {
        label: 'dynamic expression ImportExpression in web',
        web: `export default () => ({ setup() { const m = 'react'; return import(m); } });`,
        expectedSide: 'web',
        expectedCode: 'DISALLOWED_IMPORT',
      },
      {
        label: 'top-level await expression in server',
        server: 'await Promise.resolve(1);\nexport default () => ({ setup() {} });',
        expectedSide: 'server',
        expectedCode: 'LOAD_THROW',
        expectedMessage: 'Top-level await is not allowed in plugin entries',
      },
      {
        label: 'top-level for-await in web',
        web: 'for await (const x of []) { void x; }\nexport default () => ({ setup() {} });',
        expectedSide: 'web',
        expectedCode: 'LOAD_THROW',
        expectedMessage: 'Top-level await is not allowed in plugin entries',
      },
      {
        label: 'missing default factory in server',
        server: 'export const notAFactory = 123;',
        expectedSide: 'server',
        expectedCode: 'LOAD_THROW',
      },
      {
        label: 'async default factory in web',
        web: 'export default async () => ({ setup() {} });',
        expectedSide: 'web',
        expectedCode: 'LOAD_THROW',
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
      expect(
        result.diagnostics.some(d =>
          d.code === testCase.expectedCode
          && d.side === testCase.expectedSide
          && (testCase.expectedMessage === undefined || d.message === testCase.expectedMessage)),
        testCase.label,
      ).toBe(true);
    }

    // Async functions / methods inside module do not trigger top-level await.
    const nestedAsyncScan = scanPluginEntryModule(
      'server/index.mjs',
      'class Helper { async run() { return await Promise.resolve(1); } }\nexport default () => ({ async setup() { await new Helper().run(); } });',
    );
    expect(nestedAsyncScan.hasTopLevelAwait).toBe(false);
    expect(nestedAsyncScan.hasDefaultFactory).toBe(true);
    expect(auditEntryModuleSource('server', 'server/index.mjs', VALID_SERVER_SOURCE)).toEqual([]);
  });
});
