import { describe, expect, test } from 'vitest';
import { z } from 'zod';

import {
  HOST_CONTRACT_EPOCH,
  isValidPluginArchivePath,
  isValidPluginSdkAssetPath,
  parsePluginManifest,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  pluginMetadataFields,
  readUnsupportedManifestSchemaVersion,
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
      { kind: 'acme.custom-upstream:acme-ai', displayName: 'Acme AI' },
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

    expect(isValidPluginArchivePath('')).toBe(false);
    expect(isValidPluginArchivePath('/server/index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server/index.mjs/')).toBe(false);
    expect(isValidPluginArchivePath('server/../index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('./server/index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server//index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server\\index.mjs')).toBe(false);
    expect(isValidPluginArchivePath('server/index.mjs\0.txt')).toBe(false);
  });
});

describe('isValidPluginSdkAssetPath', () => {
  test('accepts canonical SDK asset paths (including in-segment dots) and rejects leading slash, traversal, and URL delimiters', () => {
    expect(isValidPluginSdkAssetPath('meta.json')).toBe(true);
    expect(isValidPluginSdkAssetPath('skill.md')).toBe(true);
    expect(isValidPluginSdkAssetPath('tarballs/floway-plugin-sdk-abcd1234-deadbeef.tgz')).toBe(true);
    expect(isValidPluginSdkAssetPath('tarballs/foo..bar.tgz')).toBe(true);

    expect(isValidPluginSdkAssetPath('')).toBe(false);
    expect(isValidPluginSdkAssetPath('/meta.json')).toBe(false);
    expect(isValidPluginSdkAssetPath('tarballs/')).toBe(false);
    expect(isValidPluginSdkAssetPath('../outside.txt')).toBe(false);
    expect(isValidPluginSdkAssetPath('tarballs/../outside.txt')).toBe(false);
    expect(isValidPluginSdkAssetPath('tarballs\\bad.tgz')).toBe(false);
    expect(isValidPluginSdkAssetPath('%2e%2e/outside.txt')).toBe(false);
    expect(isValidPluginSdkAssetPath('meta.json?v=1')).toBe(false);
    expect(isValidPluginSdkAssetPath('meta.json#frag')).toBe(false);
    expect(isValidPluginSdkAssetPath('meta.json\0')).toBe(false);
  });
});

describe('parsePluginManifest', () => {
  test('parses valid dual-side, server-only, web-only, internalHostModules, and overridesBuiltin manifests', () => {
    const full = parsePluginManifest(validManifest());
    expect(full.id).toBe('acme.custom-upstream');
    expect(full.contributions.upstreams).toEqual([
      { kind: 'acme.custom-upstream:acme-ai', displayName: 'Acme AI' },
    ]);

    const { web: _web, ...serverOnlyRaw } = validManifest();
    expect(parsePluginManifest(serverOnlyRaw).server?.entry).toBe('server/index.mjs');

    const { server: _server, ...webOnlyRaw } = validManifest();
    expect(parsePluginManifest(webOnlyRaw).web?.entry).toBe('web/index.mjs');

    const withInternalAndOverride = parsePluginManifest({
      ...validManifest(),
      internalHostModules: {
        server: ['@floway-dev/http', '@floway-dev/gateway-repo'],
      },
      contributions: {
        upstreams: [
          { kind: 'acme.custom-upstream:acme-ai', displayName: 'Acme AI' },
          { kind: 'copilot', displayName: 'Copilot Custom', overridesBuiltin: true },
        ],
      },
    });
    expect(withInternalAndOverride.internalHostModules?.server).toEqual([
      '@floway-dev/http',
      '@floway-dev/gateway-repo',
    ]);
    expect(withInternalAndOverride.contributions.upstreams?.[1]?.overridesBuiltin).toBe(true);
  });

  test('enforces namespaced contribution ownership, overridesBuiltin rules, and internalHostModules validation', () => {
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { upstreams: [{ kind: 'acme-ai', displayName: 'Bare Kind' }] },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        upstreams: [{ kind: 'acme.custom-upstream:acme-ai', displayName: 'Bad Override', overridesBuiltin: true }],
      },
    })).toThrow();

    // Manifest parsing validates internalHostModules syntax only; tier membership is enforced at SDK config/build time.
    expect(() => parsePluginManifest({
      ...validManifest(),
      internalHostModules: { server: [''] },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      internalHostModules: { server: ['@floway-dev/http', '@floway-dev/http'] },
    })).toThrow();
  });

  test('rejects invalid schema versions, ids, upstream kinds, duplicate kinds, missing entries, unsafe paths, and non-http homepages', () => {
    expect(() => parsePluginManifest({ ...validManifest(), schemaVersion: 99 })).toThrow();
    expect(() => parsePluginManifest({ ...validManifest(), id: 'Bad_Id' })).toThrow();
    expect(() => parsePluginManifest({ ...validManifest(), id: '-leading-dash' })).toThrow();
    expect(() => parsePluginManifest({ ...validManifest(), homepage: 'javascript:alert(1)' })).toThrow();

    const badKindResult = pluginManifestSchema.safeParse({
      ...validManifest(),
      contributions: { upstreams: [{ kind: 'Bad_Kind', displayName: 'Bad' }] },
    });
    expect(badKindResult.success).toBe(false);
    if (!badKindResult.success) {
      expect(badKindResult.error.issues).toHaveLength(1);
      expect(badKindResult.error.issues[0]?.path).toEqual(['contributions', 'upstreams', 0, 'kind']);
    }

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        upstreams: [
          { kind: 'acme.custom-upstream:acme-ai', displayName: 'One' },
          { kind: 'acme.custom-upstream:acme-ai', displayName: 'Two' },
        ],
      },
    })).toThrow();

    const { server: _s, web: _w, ...noEntries } = validManifest();
    expect(() => parsePluginManifest(noEntries)).toThrow();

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

  test('rejects server.entry overlapping with declared web entry, styles, or locales', () => {
    expect(() => parsePluginManifest({
      ...validManifest(),
      server: { entry: 'web/index.mjs' },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      server: { entry: 'web/styles.css' },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      server: { entry: 'web/locales/en.json' },
    })).toThrow();
  });

  test('validates contributions.customModelMetadata strict object shape and server entry requirement', () => {
    const parsed = parsePluginManifest({
      ...validManifest(),
      contributions: {
        customModelMetadata: {},
      },
    });
    expect(parsed.contributions.customModelMetadata).toEqual({});

    const { server: _omitServer, ...webOnlyBase } = validManifest();
    const webOnlyMetaResult = pluginManifestSchema.safeParse({
      ...webOnlyBase,
      contributions: {
        customModelMetadata: {},
      },
    });
    expect(webOnlyMetaResult.success).toBe(false);
    if (!webOnlyMetaResult.success) {
      expect(webOnlyMetaResult.error.issues).toHaveLength(1);
      expect(webOnlyMetaResult.error.issues[0]?.path).toEqual(['contributions', 'customModelMetadata']);
    }

    for (const invalid of [[], true, 'yes', { extra: true }]) {
      expect(() => parsePluginManifest({
        ...validManifest(),
        contributions: {
          customModelMetadata: invalid,
        },
      })).toThrow();
    }
  });

  test('validates contributions.controlRoutes and contributions.panel schemas (including PluginLocalizedText title) and side-entry invariants', () => {
    const defaultedAuthAndLocalizedPanel = parsePluginManifest({
      ...validManifest(),
      contributions: {
        controlRoutes: {},
        panel: { title: { en: '  Quota Sync  ', 'zh-Hans': '配额同步' } },
      },
    });
    expect(defaultedAuthAndLocalizedPanel.contributions.controlRoutes).toEqual({ auth: 'admin' });
    expect(defaultedAuthAndLocalizedPanel.contributions.panel).toEqual({
      title: { en: 'Quota Sync', 'zh-Hans': '配额同步' },
    });

    const authedAndUntitled = parsePluginManifest({
      ...validManifest(),
      contributions: {
        controlRoutes: { auth: 'authenticated' },
        panel: {},
      },
    });
    expect(authedAndUntitled.contributions.controlRoutes).toEqual({ auth: 'authenticated' });
    expect(authedAndUntitled.contributions.panel).toEqual({});

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { controlRoutes: { auth: 'public' } },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { controlRoutes: { auth: 'admin', extra: true } },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { panel: { title: '   ' } },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { panel: { title: 'Ok', extra: true } },
    })).toThrow();

    const { server: _s, ...webOnlyBase } = validManifest();
    expect(() => parsePluginManifest({
      ...webOnlyBase,
      contributions: { controlRoutes: {} },
    })).toThrow();

    const { web: _w, ...serverOnlyBase } = validManifest();
    expect(() => parsePluginManifest({
      ...serverOnlyBase,
      contributions: { panel: {} },
    })).toThrow();
  });

  test('validates contributions.modelsCatalog ownership, uniqueness, order, and strict schema', () => {
    const parsed = parsePluginManifest({
      ...validManifest(),
      contributions: {
        modelsCatalog: {
          transforms: [
            { id: 'acme.custom-upstream:hide-beta', order: -10 },
            { id: 'acme.custom-upstream:shared-slug' },
          ],
          formatters: [
            { id: 'acme.custom-upstream:shared-slug', order: 5 },
          ],
        },
      },
    });
    expect(parsed.contributions.modelsCatalog).toEqual({
      transforms: [
        { id: 'acme.custom-upstream:hide-beta', order: -10 },
        { id: 'acme.custom-upstream:shared-slug' },
      ],
      formatters: [
        { id: 'acme.custom-upstream:shared-slug', order: 5 },
      ],
    });

    const bareTransformResult = pluginManifestSchema.safeParse({
      ...validManifest(),
      contributions: { modelsCatalog: { transforms: [{ id: 'bare-transform' }] } },
    });
    expect(bareTransformResult.success).toBe(false);
    if (!bareTransformResult.success) {
      expect(bareTransformResult.error.issues).toHaveLength(1);
    }
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { modelsCatalog: { transforms: [{ id: 'other.plugin:hide-beta' }] } },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { modelsCatalog: { formatters: [{ id: 'other.plugin:hide-beta' }] } },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { modelsCatalog: {} },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { modelsCatalog: { transforms: [], formatters: [{ id: 'acme.custom-upstream:fmt' }] } },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { modelsCatalog: { transforms: [{ id: 'acme.custom-upstream:t' }], formatters: [] } },
    })).toThrow();

    const { server: _omittedServer, ...webOnlyManifest } = validManifest();
    expect(() => parsePluginManifest({
      ...webOnlyManifest,
      contributions: { modelsCatalog: { transforms: [{ id: 'acme.custom-upstream:hide-beta' }] } },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        modelsCatalog: {
          transforms: [
            { id: 'acme.custom-upstream:dup' },
            { id: 'acme.custom-upstream:dup', order: 1 },
          ],
        },
      },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        modelsCatalog: {
          formatters: [
            { id: 'acme.custom-upstream:dup' },
            { id: 'acme.custom-upstream:dup' },
          ],
        },
      },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { modelsCatalog: { transforms: [{ id: 'acme.custom-upstream:t', order: 1.5 }] } },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: { modelsCatalog: { unknownKey: [] } },
    })).toThrow();
  });

  test('parses valid pipelineStages contributions and rejects invalid anchors, routes, orders, empty arrays, missing server entry, ownership, and duplicates', () => {
    const parsed = parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [
          {
            id: 'acme.custom-upstream:body-limit',
            anchor: 'before-read-body',
            order: -10,
          },
          {
            id: 'acme.custom-upstream:patch-model',
            anchor: 'after-parse',
            routes: ['openaiChatCompletions', 'anthropicMessages', 'openaiResponsesInputTokens', 'openaiAudioSpeech'],
          },
        ],
      },
    });
    expect(parsed.contributions.pipelineStages).toHaveLength(2);
    expect(parsed.contributions.pipelineStages?.[0]?.routes).toBeUndefined();
    expect(parsed.contributions.pipelineStages?.[1]?.routes).toEqual([
      'openaiChatCompletions',
      'anthropicMessages',
      'openaiResponsesInputTokens',
      'openaiAudioSpeech',
    ]);

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [],
      },
    })).toThrow();

    const { server: _omittedServer, ...webOnlyBase } = validManifest();
    expect(() => parsePluginManifest({
      ...webOnlyBase,
      contributions: {
        pipelineStages: [{ id: 'acme.custom-upstream:body-limit', anchor: 'before-read-body' }],
      },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [{ id: 'body-limit', anchor: 'before-read-body' }],
      },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [{ id: 'other.plugin:body-limit', anchor: 'before-read-body' }],
      },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [
          { id: 'acme.custom-upstream:dup', anchor: 'before-read-body' },
          { id: 'acme.custom-upstream:dup', anchor: 'after-parse' },
        ],
      },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [{ id: 'acme.custom-upstream:bad-anchor', anchor: 'before-parse' }],
      },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [{ id: 'acme.custom-upstream:empty-routes', anchor: 'after-parse', routes: [] }],
      },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [{
          id: 'acme.custom-upstream:unknown-route',
          anchor: 'after-parse',
          routes: ['unknownRoute'],
        }],
      },
    })).toThrow();
    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [{
          id: 'acme.custom-upstream:dup-route',
          anchor: 'after-parse',
          routes: ['openaiChatCompletions', 'openaiChatCompletions'],
        }],
      },
    })).toThrow();

    expect(() => parsePluginManifest({
      ...validManifest(),
      contributions: {
        pipelineStages: [{
          id: 'acme.custom-upstream:bad-order-float',
          anchor: 'after-parse',
          order: 1.5,
        }],
      },
    })).toThrow();
  });
  test('accepts inline PluginLocalizedText maps on name, description, and upstream displayName and rejects invalid values', () => {
    const localized = parsePluginManifest({
      ...validManifest(),
      name: { en: 'Acme Upstream', 'zh-Hans': 'Acme 上游插件' },
      description: { en: 'Connects to Acme API', 'zh-Hans': '连接 Acme 接口' },
      contributions: {
        upstreams: [
          {
            kind: 'acme.custom-upstream:acme-ai',
            displayName: { en: 'Acme AI', 'zh-Hans': 'Acme 智能' },
          },
        ],
      },
    });
    expect(localized.name).toEqual({ en: 'Acme Upstream', 'zh-Hans': 'Acme 上游插件' });
    expect(localized.description).toEqual({ en: 'Connects to Acme API', 'zh-Hans': '连接 Acme 接口' });
    expect(localized.contributions.upstreams).toEqual([
      {
        kind: 'acme.custom-upstream:acme-ai',
        displayName: { en: 'Acme AI', 'zh-Hans': 'Acme 智能' },
      },
    ]);

    const invalid = pluginManifestSchema.safeParse({
      ...validManifest(),
      contributions: {
        upstreams: [{ kind: 'acme.custom-upstream:acme-ai', displayName: { bad_tag: 'Bad' } }],
      },
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues.map(issue => issue.path)).toEqual([
        ['contributions', 'upstreams', 0, 'displayName', 'bad_tag'],
        ['contributions', 'upstreams', 0, 'displayName', 'en'],
      ]);
    }
  });

  test('composes pluginMetadataFields cleanly and rejects unknown contribution keys', () => {
    const customSchema = z.object({ ...pluginMetadataFields }).strict();
    const parsed = customSchema.parse({
      id: 'acme.custom-plugin',
      name: 'Acme',
      version: '0.1.0',
      contributions: { upstreams: [{ kind: 'acme.custom-plugin:acme-ai', displayName: 'Acme AI' }] },
    });
    expect(parsed.id).toBe('acme.custom-plugin');
    expect(() => customSchema.parse({
      id: 'acme.custom-plugin',
      name: 'Acme',
      version: '0.1.0',
      contributions: { upstream: [] },
    })).toThrow();
  });

  test('validates contributions.scheduledJobs ownership, intervalMs, non-emptiness, uniqueness, strictness, and server entry requirement', () => {
    const { web: _web, ...serverOnlyBase } = validManifest();
    const parsed = parsePluginManifest({
      ...serverOnlyBase,
      contributions: {
        scheduledJobs: [
          {
            id: 'acme.custom-upstream:refresh-cache',
            intervalMs: 60_000,
          },
          {
            id: 'acme.custom-upstream:prune',
            intervalMs: 1,
          },
        ],
      },
    });
    expect(parsed.contributions.scheduledJobs).toEqual([
      {
        id: 'acme.custom-upstream:refresh-cache',
        intervalMs: 60_000,
      },
      {
        id: 'acme.custom-upstream:prune',
        intervalMs: 1,
      },
    ]);

    expect(() => parsePluginManifest({
      ...serverOnlyBase,
      contributions: { scheduledJobs: [] },
    })).toThrow();

    const bareIdResult = pluginManifestSchema.safeParse({
      ...serverOnlyBase,
      contributions: { scheduledJobs: [{ id: 'refresh-cache', intervalMs: 60_000 }] },
    });
    expect(bareIdResult.success).toBe(false);
    expect(bareIdResult.error?.issues).toHaveLength(1);
    expect(bareIdResult.error?.issues[0]?.path).toEqual(['contributions', 'scheduledJobs', 0, 'id']);

    const foreignIdResult = pluginManifestSchema.safeParse({
      ...serverOnlyBase,
      contributions: { scheduledJobs: [{ id: 'other.plugin:refresh-cache', intervalMs: 60_000 }] },
    });
    expect(foreignIdResult.success).toBe(false);
    expect(foreignIdResult.error?.issues).toHaveLength(1);
    expect(foreignIdResult.error?.issues[0]?.path).toEqual(['contributions', 'scheduledJobs', 0, 'id']);

    expect(() => parsePluginManifest({
      ...serverOnlyBase,
      contributions: {
        scheduledJobs: [
          { id: 'acme.custom-upstream:dup', intervalMs: 60_000 },
          { id: 'acme.custom-upstream:dup', intervalMs: 120_000 },
        ],
      },
    })).toThrow();

    for (const badInterval of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parsePluginManifest({
        ...serverOnlyBase,
        contributions: {
          scheduledJobs: [{ id: 'acme.custom-upstream:bad-interval', intervalMs: badInterval }],
        },
      })).toThrow();
    }

    expect(() => parsePluginManifest({
      ...serverOnlyBase,
      contributions: {
        scheduledJobs: [{ id: 'acme.custom-upstream:extra', intervalMs: 1_000, description: 'Not allowed' }],
      },
    })).toThrow();

    const { server: _server, ...webOnlyBase } = validManifest();
    expect(() => parsePluginManifest({
      ...webOnlyBase,
      contributions: {
        scheduledJobs: [{ id: 'acme.custom-upstream:no-server', intervalMs: 1_000 }],
      },
    })).toThrow();
  });
});

describe('readUnsupportedManifestSchemaVersion', () => {
  test('returns null for current version or non-manifest inputs and stringifies unsupported JSON versions', () => {
    expect(readUnsupportedManifestSchemaVersion(null)).toBeNull();
    expect(readUnsupportedManifestSchemaVersion([])).toBeNull();
    expect(readUnsupportedManifestSchemaVersion({})).toBeNull();
    expect(readUnsupportedManifestSchemaVersion({ schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION })).toBeNull();
    expect(readUnsupportedManifestSchemaVersion({ schemaVersion: null })).toBe('null');
    expect(readUnsupportedManifestSchemaVersion({ schemaVersion: 1 })).toBe('1');
    expect(readUnsupportedManifestSchemaVersion({ schemaVersion: '2' })).toBe('"2"');
  });
});
