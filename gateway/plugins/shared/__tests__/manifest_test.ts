import { describe, expect, test } from 'vitest';

import {
  HOST_CONTRACT_EPOCH,
  isValidPluginArchivePath,
  parsePluginManifest,
  PLUGIN_ARCHIVE_EXTENSION,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
} from '../src/index.ts';

const validManifest = () => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: 'acme.custom-upstream',
  name: 'Acme Upstream',
  version: '1.2.3',
  description: 'Acme AI provider plugin',
  author: 'Acme Corp',
  homepage: 'https://example.com/acme',
  hostCompat: {
    hostContractEpoch: HOST_CONTRACT_EPOCH,
    server: {
      '@floway-dev/upstream': { upstreamRegistry: 'abc123' },
    },
    web: {
      '@floway-dev/upstream-web': { defineUpstreamWebRegistration: 'def456' },
    },
  },
  contributions: {
    upstreams: [
      { kind: 'acme-ai', displayName: 'Acme AI' },
    ],
  },
  server: {
    entry: 'server/index.mjs',
  },
  web: {
    entry: 'web/index.mjs',
    styles: ['web/styles.css'],
    locales: {
      en: 'web/locales/en.json',
      'zh-Hans': 'web/locales/zh-Hans.json',
    },
  },
});

describe('isValidPluginArchivePath', () => {
  test('accepts normalized relative POSIX paths and rejects traversal, absolute, backslash, and control chars', () => {
    expect(isValidPluginArchivePath('server/index.mjs')).toBe(true);
    expect(isValidPluginArchivePath('web/locales/zh-Hans.json')).toBe(true);
    expect(isValidPluginArchivePath('manifest.json')).toBe(true);

    expect(isValidPluginArchivePath('')).toBe(false);
    expect(isValidPluginArchivePath('/server/index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server/index.mjs/')).toBe(false);
    expect(isValidPluginArchivePath('../server/index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server/../index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('./server/index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server//index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server\\index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server/index.mjs\0.txt')).toBe(false);
  });
});

describe('parsePluginManifest', () => {
  test('parses valid dual-side, server-only, and web-only manifests', () => {
    expect(PLUGIN_ARCHIVE_EXTENSION).toBe('.flwplg');

    const full = parsePluginManifest(validManifest());
    expect(full.id).toBe('acme.custom-upstream');
    expect(full.contributions.upstreams).toEqual([{ kind: 'acme-ai', displayName: 'Acme AI' }]);

    const { web: _web, ...serverOnlyRaw } = validManifest();
    expect(parsePluginManifest(serverOnlyRaw).server?.entry).toBe('server/index.mjs');

    const { server: _server, ...webOnlyRaw } = validManifest();
    expect(parsePluginManifest(webOnlyRaw).web?.entry).toBe('web/index.mjs');
  });

  test('rejects invalid schema versions, ids, upstream kinds, duplicate kinds, missing entries, unsafe paths, and non-http homepages', () => {
    expect(() => parsePluginManifest({ ...validManifest(), schemaVersion: 99 })).toThrow();
    expect(() => parsePluginManifest({ ...validManifest(), id: 'Bad_Id' })).toThrow();
    expect(() => parsePluginManifest({ ...validManifest(), id: '-leading-dash' })).toThrow();
    expect(() => parsePluginManifest({ ...validManifest(), homepage: 'javascript:alert(1)' })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { upstreams: [{ kind: 'Bad_Kind', displayName: 'Bad' }] },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        upstreams: [
          { kind: 'acme-ai', displayName: 'One' },
          { kind: 'acme-ai', displayName: 'Two' },
        ],
      },
    })).toThrow(/duplicate/i);

    const { server: _s, web: _w, ...noEntries } = validManifest();
    expect(() => parsePluginManifest(noEntries)).toThrow(/server or web/i);

    expect(() => parsePluginManifest({
      ...validManifest(),
      server: { entry: '../escape.mjs' },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      web: { entry: 'web/index.mjs', styles: ['/abs.css'] },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      web: { entry: 'web/index.mjs', locales: { en: 'web\\en.json' } },
    })).toThrow();
  });
});
