import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parse } from 'jsonc-parser';
import { describe, expect, test } from 'vitest';

import {
  buildPluginArchive,
  initPluginProject,
} from '@floway-dev/plugin-sdk';
import {
  buildBuiltinPluginArchive,
  discoverBuiltinUpstreamVendors,
} from '@floway-dev/plugin-sdk/repo';

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));

const bundleForWorkerd = async (entryUrl: URL, outFile: string): Promise<void> => {
  await execute(wranglerRequire.resolve('esbuild/bin/esbuild'), [
    fileURLToPath(entryUrl),
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--conditions=workerd,worker,import',
    '--external:cloudflare:*',
    '--external:node:*',
    '--external:crypto',
    `--outfile=${outFile}`,
  ]);
};

describe('Cloudflare Workers sval plugin runtime (real workerd)', () => {
  test('bundles platforms/cloudflare/entry.ts cleanly for workerd without native bindings', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'floway-cf-entry-bundle-'));
    try {
      const outFile = join(directory, 'entry.mjs');
      await bundleForWorkerd(new URL('../entry.ts', import.meta.url), outFile);
      const bundled = await readFile(outFile, 'utf8');
      expect(bundled).toContain('ExecutionDO');
      expect(bundled).toContain('export');
      expect(bundled).not.toContain('@oxc-parser/binding');
      expect(bundled).not.toContain('.node"');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test('executes all built-in and scaffolded third-party .flwplg plugins with streaming and LRU inside workerd', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'floway-plugins-workerd-'));
    try {
      const archivesBase64: Record<string, string> = {};
      const builtinBuilt = await Promise.all(
        discoverBuiltinUpstreamVendors().map(async vendor => {
          const built = await buildBuiltinPluginArchive(vendor, {
            writeArchive: false,
          });
          return [vendor, Buffer.from(built.archiveBytes).toString('base64')] as const;
        }),
      );
      for (const [vendor, b64] of builtinBuilt) {
        archivesBase64[vendor] = b64;
      }

      const thirdPartySpecs = [
        { key: 'acme', id: 'example.acme', kind: 'acme', displayName: 'Acme AI' },
        { key: 'beta', id: 'example.beta', kind: 'beta', displayName: 'Beta AI' },
        { key: 'gamma', id: 'example.gamma', kind: 'gamma', displayName: 'Gamma AI' },
        { key: 'delta', id: 'example.delta', kind: 'delta', displayName: 'Delta AI' },
      ] as const;

      const thirdPartyBuilt = await Promise.all([
        ...thirdPartySpecs.map(async spec => {
          const pluginDir = join(directory, `${spec.key}-plugin`);
          initPluginProject(pluginDir, {
            id: spec.id,
            kind: spec.kind,
            displayName: spec.displayName,
          });
          const built = await buildPluginArchive({
            configPath: join(pluginDir, 'floway.plugin.ts'),
            writeArchive: false,
          });
          return [spec.key, Buffer.from(built.archiveBytes).toString('base64')] as const;
        }),
        (async () => {
          const crasherDir = join(directory, 'crasher-plugin');
          initPluginProject(crasherDir, {
            id: 'example.crasher',
            kind: 'crasher',
            displayName: 'Crasher AI',
          });
          await writeFile(
            join(crasherDir, 'src/server/index.ts'),
            `export const setup = (): void => {\n  throw new Error('boom from workerd sval setup');\n};\n`,
          );
          const built = await buildPluginArchive({
            configPath: join(crasherDir, 'floway.plugin.ts'),
            writeArchive: false,
          });
          return ['crasher', Buffer.from(built.archiveBytes).toString('base64')] as const;
        })(),
        (async () => {
          const enricherDir = join(directory, 'vendor-enricher-plugin');
          await mkdir(join(enricherDir, 'src/server'), { recursive: true });
          await writeFile(
            join(enricherDir, 'floway.plugin.ts'),
            [
              "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
              'export default defineFlowayPlugin({',
              "  id: 'acme.vendor-enricher',",
              "  name: { en: 'Acme Vendor Enricher', 'zh-Hans': 'Acme 供应商元数据' },",
              "  version: '0.1.0',",
              "  description: 'Enriches Acme Aggregator model limits, modalities, and pricing',",
              '  contributions: {',
              '    customModelMetadata: {},',
              '  },',
              "  server: { entry: './src/server/index.ts' },",
              '});',
              '',
            ].join('\n'),
          );
          await writeFile(
            join(enricherDir, 'src/server/index.ts'),
            [
              'import type {',
              '  CustomModelMetadataContext,',
              '  CustomModelMetadataEnricher,',
              '  CustomModelMetadataEntry,',
              '  ServerPluginContext,',
              "} from '@floway-dev/plugin-sdk';",
              "import { parseNonNegativeDecimalString, tokenBasePricing, type PriceVector } from '@floway-dev/pricing';",
              'import {',
              '  isRecord,',
              '  reconcileGenerationForEndpoints,',
              '  type InputModality,',
              '  type Modality,',
              '  type UpstreamModelConfig,',
              "} from '@floway-dev/upstream-shared';",
              '',
              'interface CachedMeta {',
              '  readonly label: string;',
              '  readonly promptPer1m: string;',
              '  readonly completionPer1m: string;',
              '}',
              '',
              'const enrichFromRaw = ({ model, rawItem }: CustomModelMetadataEntry): UpstreamModelConfig => {',
              '  if (!isRecord(rawItem)) return model;',
              "  const contextLength = typeof rawItem.acme_context_length === 'number' ? rawItem.acme_context_length : undefined;",
              '  const inputModalities = Array.isArray(rawItem.acme_modalities)',
              "    ? rawItem.acme_modalities.filter((m): m is InputModality => m === 'text' || m === 'image' || m === 'audio')",
              '    : [];',
              '  const outputModalities = Array.isArray(rawItem.acme_output_modalities)',
              "    ? rawItem.acme_output_modalities.filter((m): m is Modality => m === 'text' || m === 'image')",
              '    : [];',
              "  const generation = model.kind === 'generation' && (inputModalities.length > 0 || outputModalities.length > 0)",
              '    ? reconcileGenerationForEndpoints({',
              '        ...model.generation,',
              '        modalities: {',
              "          input: inputModalities.length > 0 ? inputModalities : ['text'],",
              "          output: outputModalities.length > 0 ? outputModalities : ['text'],",
              '        },',
              '      }, model.endpoints)',
              '    : model.generation;',
              '  if (contextLength === undefined && generation === model.generation) return model;',
              '  return {',
              '    ...model,',
              '    ...(contextLength !== undefined ? { limits: { ...(model.limits ?? {}), max_context_window_tokens: contextLength } } : {}),',
              "    ...(model.kind === 'generation' && generation !== undefined ? { generation } : {}),",
              '  };',
              '};',
              '',
              'const enrichCatalog: CustomModelMetadataEnricher = async (',
              '  entries: readonly CustomModelMetadataEntry[],',
              '  ctx: CustomModelMetadataContext,',
              ') => {',
              '  const key = `meta:${ctx.upstreamId}`;',
              '  const existing = await ctx.kv.get<CachedMeta>(key);',
              "  const state = existing !== null ? 'hit' : 'miss';",
              '  const meta: CachedMeta = existing !== null',
              '    ? existing.value',
              "    : { label: 'Acme Nova Pro', promptPer1m: '2.50', completionPer1m: '10.00' };",
              '  if (existing === null) {',
              '    await ctx.kv.set(key, meta, { ttlMs: 600_000 });',
              '  }',
              '  const rates: PriceVector = {',
              "    input_tokens: parseNonNegativeDecimalString(meta.promptPer1m, 'promptPer1m'),",
              "    output_tokens: parseNonNegativeDecimalString(meta.completionPer1m, 'completionPer1m'),",
              '  };',
              '  return entries.map(entry => {',
              '    const model = enrichFromRaw(entry);',
              "    if (model.upstreamModelId !== 'acme/nova-pro') return model;",
              '    return {',
              '      ...model,',
              '      display_name: `${meta.label} (${state})`,',
              '      pricing: tokenBasePricing(rates),',
              '    };',
              '  });',
              '};',
              '',
              'export const setup = (ctx: ServerPluginContext): void => {',
              '  ctx.registerCustomModelMetadata(enrichCatalog);',
              '};',
              '',
            ].join('\n'),
          );
          const built = await buildPluginArchive({
            configPath: join(enricherDir, 'floway.plugin.ts'),
            writeArchive: false,
          });
          return ['vendorEnricher', Buffer.from(built.archiveBytes).toString('base64')] as const;
        })(),
        (async () => {
          const opsDir = join(directory, 'ops-console-plugin');
          await mkdir(join(opsDir, 'src/server'), { recursive: true });
          await writeFile(
            join(opsDir, 'floway.plugin.ts'),
            [
              "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
              'export default defineFlowayPlugin({',
              "  id: 'acme.ops-console',",
              "  name: 'Acme Ops Console',",
              "  version: '1.0.0',",
              "  contributions: { controlRoutes: { auth: 'admin' } },",
              "  server: { entry: './src/server/index.ts' },",
              '});',
              '',
            ].join('\n'),
            'utf8',
          );
          await writeFile(
            join(opsDir, 'src/server/index.ts'),
            [
              "import { Hono } from 'hono';",
              "import type { PluginControlRoutesVars, ServerPluginContext } from '@floway-dev/plugin-sdk';",
              '',
              'export const setup = (ctx: ServerPluginContext): void => {',
              '  ctx.registerControlRoutes(',
              '    new Hono<{ Variables: PluginControlRoutesVars }>()',
              "      .get('/note', async c => {",
              "        const entry = await ctx.kv.get<{ text: string }>('note');",
              '        return c.json({',
              '          envIsUndefined: c.env === undefined,',
              "          operator: c.get('auth').user.username,",
              "          adminKeyStripped: c.req.header('x-floway-admin-key') === undefined,",
              "          traceId: c.req.header('x-trace-id') ?? null,",
              '          text: entry?.value.text ?? null,',
              '          version: entry?.version ?? 0,',
              '        });',
              '      })',
              "      .post('/note', async c => {",
              '        const body = await c.req.json<{ text: string }>();',
              "        const res = await ctx.kv.setIfAbsent('note', { text: body.text });",
              "        if (!res.ok) return c.json({ error: 'CAS conflict' }, 409);",
              '        return c.json({ version: res.version }, 201);',
              '      }),',
              '  );',
              '};',
              '',
            ].join('\n'),
            'utf8',
          );
          const built = await buildPluginArchive({
            configPath: join(opsDir, 'floway.plugin.ts'),
            writeArchive: false,
          });
          return ['opsConsole', Buffer.from(built.archiveBytes).toString('base64')] as const;
        })(),
        (async () => {
          const cronDir = join(directory, 'cron-plugin');
          await mkdir(join(cronDir, 'src/server'), { recursive: true });
          await writeFile(
            join(cronDir, 'floway.plugin.ts'),
            [
              "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
              'export default defineFlowayPlugin({',
              "  id: 'example.cron',",
              "  name: 'Example Cron',",
              "  version: '0.1.0',",
              '  contributions: {',
              '    scheduledJobs: [',
              "      { id: 'example.cron:heartbeat', intervalMs: 60_000 },",
              '    ],',
              '  },',
              "  server: { entry: './src/server/index.ts' },",
              '});',
              '',
            ].join('\n'),
            'utf8',
          );
          await writeFile(
            join(cronDir, 'src/server/index.ts'),
            [
              "import type { ServerPluginContext } from '@floway-dev/plugin-sdk';",
              '',
              'export const setup = (ctx: ServerPluginContext): void => {',
              "  ctx.registerScheduledJob('example.cron:heartbeat', async jobCtx => {",
              "    const runs = await jobCtx.kv.increment('runs', 1);",
              "    await jobCtx.kv.set('lastLocation', jobCtx.runtimeLocation ?? 'none');",
              "    await jobCtx.files.put('last-run.txt', `${runs}:${jobCtx.runtimeLocation ?? 'none'}`);",
              '  });',
              '};',
              '',
            ].join('\n'),
            'utf8',
          );
          const built = await buildPluginArchive({
            configPath: join(cronDir, 'floway.plugin.ts'),
            writeArchive: false,
          });
          return ['cron', Buffer.from(built.archiveBytes).toString('base64')] as const;
        })(),
      ]);
      for (const [key, b64] of thirdPartyBuilt) {
        archivesBase64[key] = b64;
      }

      const config = parse(await readFile(new URL('../../../wrangler.example.jsonc', import.meta.url), 'utf8')) as {
        compatibility_date: string;
        compatibility_flags: string[];
      };

      await bundleForWorkerd(
        new URL('./test-utils/plugins-workerd-worker.ts', import.meta.url),
        join(directory, 'worker.js'),
      );

      await writeFile(
        join(directory, 'archives.json'),
        JSON.stringify(archivesBase64),
      );
      await writeFile(
        join(directory, 'upstream.js'),
        'import { upstreamWorker } from "./worker.js"; export default upstreamWorker;\n',
      );
      await writeFile(
        join(directory, 'subject.js'),
        'import { subjectWorker } from "./worker.js"; export default subjectWorker;\n',
      );
      const runnerExports = [
        'allBuiltinsLoadAndRollbackInWorkerd',
        'customAndCopilotStreamingAndDynamicRouteInWorkerd',
        'lazyPostAuthFourPluginsNoStarvationInWorkerd',
        'coldIsolatePluginReportsNeverFabricateActiveInWorkerd',
        'customModelMetadataLazyAndKvPersistenceInWorkerd',
        'controlRoutesSanitizedAndKvPersistsAcrossLruEvictionInWorkerd',
        'scheduledJobRunsViaLazyLeaseAndPersistsKvInWorkerd',
      ] as const;
      await writeFile(
        join(directory, 'runner.js'),
        `export {\n${runnerExports.map(name => `  ${name},`).join('\n')}\n} from "./worker.js";\n`,
      );

      const compat = `compatibilityDate = ${JSON.stringify(config.compatibility_date)},
    compatibilityFlags = ${JSON.stringify(config.compatibility_flags)},`;

      const configPath = join(directory, 'config.capnp');
      await writeFile(configPath, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "upstream", worker = (
      ${compat}
      modules = [
        (name = "upstream.js", esModule = embed "upstream.js"),
        (name = "worker.js", esModule = embed "worker.js"),
      ]
    )),
    (name = "subject", worker = (
      ${compat}
      bindings = [(name = "UPSTREAM", service = "upstream")],
      modules = [
        (name = "subject.js", esModule = embed "subject.js"),
        (name = "worker.js", esModule = embed "worker.js"),
      ]
    )),
    (name = "runner", worker = (
      ${compat}
      bindings = [
        (name = "SUBJECT", service = "subject"),
        (name = "ARCHIVES_JSON", text = embed "archives.json"),
      ],
      modules = [
        (name = "runner.js", esModule = embed "runner.js"),
        (name = "worker.js", esModule = embed "worker.js"),
      ]
    )),
  ]
);
`);

      const { stdout, stderr } = await execute(
        wranglerRequire.resolve('workerd/bin/workerd'),
        ['test', configPath],
        { timeout: 60_000 },
      );
      const output = stdout + stderr;
      expect(output, output).not.toContain('[ FAIL ]');
      expect(output.match(/\[ PASS \]/g), output).toHaveLength(runnerExports.length);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);
});
