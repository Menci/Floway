import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { build as viteBuild } from 'vite';
import { describe, expect, test } from 'vitest';

import {
  createPluginFactoryBundler,
  transformChunkToPluginFactory,
} from '../../src/sdk/factory-bundle-plugin.ts';
import { auditEntryModuleSource } from '@floway-dev/gateway-plugins/archive';
import { createHostImport } from '@floway-dev/gateway-plugins-shared';

const evalPluginFactory = async (
  code: string,
  hostModules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Promise<Record<string, unknown>> => {
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  const mod = await import(dataUrl) as { default: (hostImport: ReturnType<typeof createHostImport>) => Record<string, unknown> };
  return mod.default(createHostImport(hostModules));
};

describe('transformChunkToPluginFactory', () => {
  test('rewrites named, aliased, default, namespace, mixed, side-effect imports and exports with exact symbol tracking', async () => {
    const chunk = [
      'import { z, string as str } from "zod";',
      'import React, { useState as useS } from "react";',
      'import * as honoClient from "hono/client";',
      'import DefaultOnly from "react-dom";',
      'import "@floway-dev/pricing";',
      'export { hc as makeClient } from "hono/client";',
      'export const answer = 42;',
      'export default function run() {',
      '  return { z, str, React, useS, honoClient, DefaultOnly };',
      '}',
    ].join('\n');

    const result = transformChunkToPluginFactory(chunk, {
      filename: 'web/index.mjs',
      side: 'web',
    });

    expect([...result.importedSymbols.zod!].sort()).toEqual(['string', 'z']);
    expect([...result.importedSymbols.react!].sort()).toEqual(['default', 'useState']);
    expect([...result.importedSymbols['hono/client']!].sort()).toEqual(['*', 'hc']);
    expect([...result.importedSymbols['react-dom']!].sort()).toEqual(['default']);
    expect([...result.importedSymbols['@floway-dev/pricing']!].sort()).toEqual(['*']);
    expect([...result.exportedNames].sort()).toEqual(['answer', 'default', 'makeClient']);
    expect(result.hasNamespaceReexport).toBe(false);

    const evaluated = await evalPluginFactory(result.code, {
      zod: { z: 'Z_OBJ', string: 'STR_FN' },
      react: { useState: 'USE_STATE_FN' },
      'react-dom': { default: 'REACT_DOM_DEFAULT' },
      'hono/client': { hc: 'HC_FN' },
      '@floway-dev/pricing': {},
    });

    expect(evaluated.answer).toBe(42);
    expect(evaluated.makeClient).toBe('HC_FN');
    const runResult = (evaluated.default as () => Record<string, unknown>)();
    expect(runResult.z).toBe('Z_OBJ');
    expect(runResult.str).toBe('STR_FN');
    expect(runResult.useS).toBe('USE_STATE_FN');
    expect(runResult.React).toEqual({ useState: 'USE_STATE_FN' });
    expect(runResult.DefaultOnly).toBe('REACT_DOM_DEFAULT');
    expect(runResult.honoClient).toEqual({ hc: 'HC_FN' });
  });

  test('picks a unique import parameter name when chunk code already declares __flowayImport', async () => {
    const chunk = [
      'import { z } from "zod";',
      'const __flowayImport = "user-local-value";',
      'export const result = { local: __flowayImport, zodRef: z };',
    ].join('\n');

    const transformed = transformChunkToPluginFactory(chunk, {
      filename: 'server/index.mjs',
      side: 'server',
    });

    const evaluated = await evalPluginFactory(transformed.code, {
      zod: { z: 'HOST_ZOD' },
    });
    expect(evaluated.result).toEqual({ local: 'user-local-value', zodRef: 'HOST_ZOD' });
  });

  test('omits default when rewriting export * from host modules and supports multiple export * statements', async () => {
    const chunk = [
      'export * from "zod";',
      'export * from "hono";',
      'export * as honoNs from "hono/client";',
      'export const own = true;',
    ].join('\n');

    const transformed = transformChunkToPluginFactory(chunk, {
      filename: 'server/index.mjs',
      side: 'server',
    });

    const evaluated = await evalPluginFactory(transformed.code, {
      zod: { default: 'ZOD_DEFAULT', z: 'Z_FN' },
      hono: { default: 'HONO_DEFAULT', Hono: 'HONO_CLASS' },
      'hono/client': { default: 'CLIENT_DEFAULT', hc: 'HC_FN' },
    });

    expect('default' in evaluated).toBe(false);
    expect(evaluated.z).toBe('Z_FN');
    expect(evaluated.Hono).toBe('HONO_CLASS');
    expect(evaluated.honoNs).toEqual({ default: 'CLIENT_DEFAULT', hc: 'HC_FN' });
    expect(evaluated.own).toBe(true);
    expect(transformed.hasNamespaceReexport).toBe(true);
    expect([...transformed.exportedNames].sort()).toEqual(['honoNs', 'own']);
  });

  test('rejects non-whitelisted external imports and dynamic import()', () => {
    expect(() => transformChunkToPluginFactory(
      'import fs from "node:fs"; export default fs;',
      { filename: 'server/index.mjs', side: 'server' },
    )).toThrow(/Disallowed external import "node:fs"/);

    expect(() => transformChunkToPluginFactory(
      'export default () => import("zod");',
      { filename: 'server/index.mjs', side: 'server' },
    )).toThrow(/Disallowed dynamic import\("zod"\)/);
  });
});

describe('createPluginFactoryBundler in Vite 8 / Rolldown', () => {
  const buildWithFiles = async (
    side: 'server' | 'web',
    files: Readonly<Record<string, string>>,
    entryFile = 'entry.ts',
  ) => {
    const dir = mkdtempSync(join(tmpdir(), 'floway-factory-plugin-'));
    try {
      for (const [relPath, content] of Object.entries(files)) {
        writeFileSync(join(dir, relPath), content, 'utf8');
      }
      const entry = join(dir, entryFile);
      const { plugin, capture } = createPluginFactoryBundler({ side });
      const output = await viteBuild({
        configFile: false,
        logLevel: 'silent',
        mode: 'production',
        root: dir,
        plugins: [plugin],
        build: {
          write: false,
          minify: false,
          rolldownOptions: {
            input: entry,
            preserveEntrySignatures: 'strict',
            output: { format: 'es', codeSplitting: false },
          },
        },
      });
      const first = Array.isArray(output) ? output[0]! : output;
      const chunk = ('output' in first ? first.output : []).find(o => o.type === 'chunk');
      if (chunk?.type !== 'chunk') {
        throw new Error('Expected emitted JS chunk');
      }
      return { code: chunk.code, capture };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const buildWithEntry = (side: 'server' | 'web', source: string) =>
    buildWithFiles(side, { 'entry.ts': source });

  test('rejects platform builtins (including query suffixes and platform schemes) and non-whitelisted @floway-dev/*', async () => {
    await expect(buildWithEntry(
      'server',
      'import fsRaw from "fs?raw"; export default () => fsRaw;',
    )).rejects.toThrow(/Disallowed platform builtin import "fs\?raw"/);

    await expect(buildWithEntry(
      'server',
      'import { env } from "cloudflare:workers"; export default () => env;',
    )).rejects.toThrow(/Disallowed platform builtin import "cloudflare:workers"/);

    await expect(buildWithEntry(
      'web',
      'import { getRepo } from "@floway-dev/gateway-repo"; export default () => getRepo();',
    )).rejects.toThrow(/Disallowed host package import "@floway-dev\/gateway-repo"/);
  });

  test('rejects non-whitelisted host package subpaths and host-shared UI singletons', async () => {
    await expect(buildWithEntry(
      'web',
      'import { createRoot } from "react-dom/client"; export default () => createRoot;',
    )).rejects.toThrow(/Disallowed host package import "react-dom\/client"/);

    await expect(buildWithEntry(
      'web',
      'import { Button } from "@fluentui/react-components"; export default () => Button;',
    )).rejects.toThrow(/Disallowed host package import "@fluentui\/react-components"/);

    await expect(buildWithEntry(
      'web',
      'import { useNavigate } from "react-router"; export default () => useNavigate;',
    )).rejects.toThrow(/Disallowed host package import "react-router"/);
  });

  test('externalizes whitelisted host specifiers and produces an auditable plugin factory', async () => {
    const { code, capture } = await buildWithEntry(
      'server',
      'import { z } from "zod"; export const setup = () => z.string();',
    );
    expect([...capture.importedSymbols.zod!]).toEqual(['z']);
    expect([...capture.exportedNames]).toEqual(['setup']);
    expect(capture.hasNamespaceReexport).toBe(false);
    expect(auditEntryModuleSource('server', 'server/index.mjs', code)).toEqual([]);

    const evaluated = await evalPluginFactory(code, {
      zod: { z: { string: () => 'string-schema' } },
    });
    expect((evaluated.setup as () => string)()).toBe('string-schema');
  });

  test('sorts emitted CSS bundle assets deterministically by fileName', () => {
    const { plugin, capture } = createPluginFactoryBundler({ side: 'web' });
    const hook = plugin.generateBundle;
    const handler = typeof hook === 'function' ? hook : hook?.handler;
    expect(handler).toBeDefined();

    const fakeBundle = {
      'z-last.css': { type: 'asset' as const, fileName: 'z-last.css', source: '.z { color: red; }' },
      'entry.mjs': {
        type: 'chunk' as const,
        fileName: 'web/index.mjs',
        code: 'export const setup = () => {};',
        modules: { 'entry.ts': {} },
      },
      'a-first.css': { type: 'asset' as const, fileName: 'a-first.css', source: '.a { color: blue; }' },
      'm-mid.css': {
        type: 'asset' as const,
        fileName: 'm-mid.css',
        source: new TextEncoder().encode('.m { color: green; }'),
      },
    };

    (handler as (this: unknown, opts: unknown, bundle: unknown) => void).call({}, {}, fakeBundle);
    expect(capture.emittedCss).toBe('.a { color: blue; }\n.m { color: green; }\n.z { color: red; }');
  });
});
