import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { build as viteBuild } from 'vite';
import { describe, expect, test } from 'vitest';

import { auditPluginBundleJs } from '../src/audit.ts';
import { b2FactoryPlugin, transformChunkToB2Factory } from '../src/b2-factory-plugin.ts';
import { createHostImport } from '@floway-dev/gateway-plugins-shared';

const evalB2Factory = async (
  code: string,
  hostModules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Promise<Record<string, unknown>> => {
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  const mod = await import(dataUrl) as { default: (hostImport: ReturnType<typeof createHostImport>) => Record<string, unknown> };
  return mod.default(createHostImport(hostModules));
};

describe('auditPluginBundleJs', () => {
  test('accepts a clean B2 factory module with zero residual imports', () => {
    const clean = [
      'export default (__flowayImport) => {',
      '  const { z } = __flowayImport("zod");',
      '  return { default: { schema: z } };',
      '};',
    ].join('\n');
    expect(auditPluginBundleJs(clean, 'server/index.mjs')).toEqual([]);
  });

  test('reports static imports, re-exports, nested dynamic import(), and syntax errors', () => {
    const dirty = [
      'import fs from "node:fs";',
      'export * from "zod";',
      'export { Hono } from "hono";',
      'export default () => {',
      '  const load = () => import("node:path");',
      '  return { fs, load };',
      '};',
    ].join('\n');
    const issues = auditPluginBundleJs(dirty, 'dirty.mjs');
    expect(issues.length).toBe(4);
    expect(issues[0]).toContain('node:fs');
    expect(issues[1]).toContain('zod');
    expect(issues[2]).toContain('hono');
    expect(issues[3]).toContain('dynamic import()');

    const brokenSyntax = auditPluginBundleJs('export default ( => {', 'broken.mjs');
    expect(brokenSyntax.length).toBeGreaterThan(0);
    expect(brokenSyntax[0]).toContain('Syntax error');
  });
});

describe('transformChunkToB2Factory', () => {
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

    const allowed = new Set(['zod', 'react', 'hono/client', 'react-dom', '@floway-dev/pricing']);
    const result = transformChunkToB2Factory(chunk, {
      filename: 'web/index.mjs',
      side: 'web',
      allowedHostSpecifiers: allowed,
    });

    expect(auditPluginBundleJs(result.code, 'web/index.mjs')).toEqual([]);
    expect([...result.importedSymbols.zod!].sort()).toEqual(['string', 'z']);
    expect([...result.importedSymbols.react!].sort()).toEqual(['default', 'useState']);
    expect([...result.importedSymbols['hono/client']!].sort()).toEqual(['*', 'hc']);
    expect([...result.importedSymbols['react-dom']!].sort()).toEqual(['default']);
    expect([...result.importedSymbols['@floway-dev/pricing']!].sort()).toEqual(['*']);

    const evaluated = await evalB2Factory(result.code, {
      zod: { z: 'Z_OBJ', string: 'STR_FN' },
      // Simulate CJS-like namespace without explicit default (fallback to module object)
      react: { useState: 'USE_STATE_FN' },
      // Simulate explicit default export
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

  test('rejects non-whitelisted external imports and dynamic import()', () => {
    expect(() => transformChunkToB2Factory(
      'import fs from "node:fs"; export default fs;',
      { filename: 'server/index.mjs', side: 'server' },
    )).toThrow(/Disallowed external import "node:fs"/);

    expect(() => transformChunkToB2Factory(
      'export default () => import("zod");',
      { filename: 'server/index.mjs', side: 'server' },
    )).toThrow(/Disallowed dynamic import\(\)/);
  });
});

describe('b2FactoryPlugin in Vite 8 / Rolldown', () => {
  const buildWithEntry = async (side: 'server' | 'web', source: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'floway-b2-plugin-'));
    try {
      const entry = join(dir, 'entry.ts');
      writeFileSync(entry, source, 'utf8');
      const { plugin, capture } = b2FactoryPlugin({ side });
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

  test('rejects node:*, cloudflare:*, and non-whitelisted @floway-dev/* imports during bundling', async () => {
    await expect(buildWithEntry(
      'server',
      'import { readFileSync } from "node:fs"; export default () => readFileSync("x");',
    )).rejects.toThrow(/Disallowed platform builtin import "node:fs"/);

    await expect(buildWithEntry(
      'server',
      'import { env } from "cloudflare:workers"; export default () => env;',
    )).rejects.toThrow(/Disallowed platform builtin import "cloudflare:workers"/);

    await expect(buildWithEntry(
      'web',
      'import { getRepo } from "@floway-dev/gateway-repo"; export default () => getRepo();',
    )).rejects.toThrow(/Disallowed host package import "@floway-dev\/gateway-repo"/);
  });

  test('externalizes whitelisted host specifiers and produces auditable B2 factory', async () => {
    const { code, capture } = await buildWithEntry(
      'server',
      'import { z } from "zod"; export default { setup() { return z.string(); } };',
    );
    expect(auditPluginBundleJs(code, 'server/index.mjs')).toEqual([]);
    expect([...capture.importedSymbols.zod!]).toEqual(['z']);

    const evaluated = await evalB2Factory(code, {
      zod: { z: { string: () => 'string-schema' } },
    });
    expect((evaluated.default as { setup: () => string }).setup()).toBe('string-schema');
  });
});
