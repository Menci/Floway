import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { checkPluginArchive, resolvePluginLocalizedText } from '../../src/index.ts';
import { packSdkDistribution, type PackSdkResult } from '../../src/repo/index.ts';
import { writeAcmeRequestGuardPlugin } from '../testing.ts';
import {
  HOST_COMPAT_TABLE,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
  isValidPluginSdkTarballFilename,
  PLUGIN_KV_MAX_VALUE_BYTES,
  PLUGIN_STORAGE_DEFAULT_LIST_LIMIT,
  PLUGIN_STORAGE_MAX_KEY_LENGTH,
  PLUGIN_STORAGE_MAX_LIST_LIMIT,
  type HostCompatTable,
} from '@floway-dev/gateway-plugins-shared';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const INSTALLED_TS_VERSION = (JSON.parse(
  readFileSync(resolve(REPO_ROOT, 'node_modules/typescript/package.json'), 'utf8'),
) as { version: string }).version;

const FIXED_TIMESTAMP = '2026-12-18T12:00:00.000Z';
const ADMIN_KEY = 'e2e-admin-secret';

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const readBody = (req: IncomingMessage): Promise<Uint8Array> =>
  new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolveBody(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

const listTarEntries = async (tarballPath: string): Promise<string[]> => {
  const { stdout } = await execFileAsync('tar', ['-tzf', tarballPath], { encoding: 'utf8' });
  return stdout.split('\n').map(line => line.trim()).filter(Boolean);
};

const readTarEntryText = async (tarballPath: string, entryPath: string): Promise<string> => {
  const { stdout } = await execFileAsync('tar', ['-xzf', tarballPath, '-O', entryPath], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
};

describe('packSdkDistribution end-to-end workflow', () => {
  let sdkOut1: string;
  let packed1: PackSdkResult;
  let activeSdkDir: string;
  let pluginDir: string;
  let localTarballRel: string;
  let server: Server;
  let baseUrl: string;
  const installedPlugins = new Map<string, { version: string; sha256: string }>();
  const serverRequests: string[] = [];

  const runInPluginDir = async (cmd: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> => {
    try {
      return await execFileAsync(cmd, [...args], {
        cwd: pluginDir,
        encoding: 'utf8',
      });
    } catch (error) {
      const execErr = error as { stdout?: string; stderr?: string; message?: string };
      const details = [execErr.stdout?.trim(), execErr.stderr?.trim()].filter(Boolean).join('\n');
      throw new Error(
        details.length > 0 ? `${execErr.message ?? cmd}\n${details}` : (execErr.message ?? String(error)),
        { cause: error },
      );
    }
  };

  beforeAll(async () => {
    sdkOut1 = makeTempDir('floway-sdk-out-1-');
    packed1 = await packSdkDistribution({
      outDir: sdkOut1,
      commit: '1111aaaa2222bbbb',
      generatedAt: FIXED_TIMESTAMP,
    });
    activeSdkDir = sdkOut1;

    const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      serverRequests.push(`${req.method} ${url.pathname}`);

      if (req.method === 'GET' && url.pathname === '/api/plugins/sdk/meta.json') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(readFileSync(join(activeSdkDir, 'meta.json')));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/plugins/sdk/tarballs/')) {
        const filename = decodeURIComponent(url.pathname.slice('/api/plugins/sdk/tarballs/'.length));
        const filePath = join(activeSdkDir, 'tarballs', filename);
        if (!isValidPluginSdkTarballFilename(filename) || !existsSync(filePath)) {
          sendJson(res, 404, { error: 'Not Found' });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(readFileSync(filePath));
        return;
      }

      if (req.headers['x-floway-admin-key'] !== ADMIN_KEY) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (req.method === 'POST' && (url.pathname === '/api/plugins/validate' || url.pathname === '/api/plugins')) {
        const bytes = await readBody(req);
        const checked = await checkPluginArchive(bytes);
        if (!checked.ok || checked.manifest === null) {
          const diagnosticErrors = checked.diagnostics
            .filter(diag => diag.severity === 'error')
            .map(diag => diag.message)
            .join('; ');
          sendJson(res, 400, {
            error: checked.archiveError ?? (diagnosticErrors.length > 0 ? diagnosticErrors : 'Invalid plugin archive'),
            diagnostics: checked.diagnostics,
          });
          return;
        }
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const manifest = checked.manifest;
        let statusCode = 200;
        if (url.pathname === '/api/plugins') {
          const existed = installedPlugins.has(manifest.id);
          installedPlugins.set(manifest.id, { version: manifest.version, sha256 });
          statusCode = existed ? 200 : 201;
        }
        sendJson(res, statusCode, {
          id: manifest.id,
          name: resolvePluginLocalizedText(manifest.name, 'en'),
          version: manifest.version,
          sha256,
          enabled: true,
          createdAt: FIXED_TIMESTAMP,
          updatedAt: FIXED_TIMESTAMP,
          manifest,
          serverStatus: 'active',
          webStatus: 'compatible',
          status: 'active',
          inUse: [],
          diagnostics: [],
        });
        return;
      }

      sendJson(res, 404, { error: `Unhandled ${req.method} ${url.pathname}` });
    };

    server = createServer((req, res) => {
      void handleRequest(req, res).catch(error => {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      });
    });

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;

    pluginDir = join(makeTempDir('floway-standalone-plugin-'), 'acme-e2e');
    mkdirSync(join(pluginDir, '.floway'), { recursive: true });
    localTarballRel = `./.floway/${packed1.meta.filename}`;
    copyFileSync(packed1.tarballPath, join(pluginDir, localTarballRel));
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'bootstrap', private: true, type: 'module' }));

    await runInPluginDir('pnpm', [
      'add',
      '-D',
      `file:${localTarballRel}`,
      `typescript@${INSTALLED_TS_VERSION}`,
      '--prefer-offline',
      '--ignore-scripts',
    ]);
  }, 120_000);

  afterAll(async () => {
    if (server !== undefined) {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  }, 30_000);

  test('produces deterministic, minimal tarballs with whitelist-only tsconfig paths and clean host-compat.json', async () => {
    const sdkOut2 = makeTempDir('floway-sdk-out-2-');
    const packed2 = await packSdkDistribution({
      outDir: sdkOut2,
      commit: '1111aaaa2222bbbb',
      generatedAt: FIXED_TIMESTAMP,
    });

    expect(packed1.meta.sha256).toBe(packed2.meta.sha256);
    expect(packed1.meta.filename).toBe(packed2.meta.filename);
    expect(existsSync(packed1.metaPath)).toBe(true);
    expect(existsSync(packed1.skillPath)).toBe(true);
    expect(existsSync(packed1.tarballPath)).toBe(true);

    // Tarball hygiene assertions: no script-assets leak, no sval, tiny cli.mjs, single host-compat.json, whitelist-only tsconfig paths.
    const entries = await listTarEntries(packed1.tarballPath);
    expect(entries.some(entry => entry.includes('script-assets.generated'))).toBe(false);
    expect(entries.some(entry => entry.includes('gateway/agent-setup/runtime/'))).toBe(false);
    expect(entries).toContain('package/types/vendor/@fluentui/react-utilities/index.d.ts');

    const packagedPkgJson = JSON.parse(await readTarEntryText(packed1.tarballPath, 'package/package.json')) as {
      readonly dependencies: Record<string, string>;
    };
    expect(packagedPkgJson.dependencies.sval).toBeUndefined();

    const cliJs = await readTarEntryText(packed1.tarballPath, 'package/dist/cli.mjs');
    const indexJs = await readTarEntryText(packed1.tarballPath, 'package/dist/index.mjs');
    expect(Buffer.byteLength(cliJs, 'utf8')).toBeLessThan(10_240);
    expect(cliJs).toContain('./index.mjs');
    expect(cliJs).not.toContain('sval');
    expect(indexJs).not.toContain('sval');
    // HOST_COMPAT_TABLE must live only in host-compat.json, not duplicated in dist/index.mjs.
    expect(indexJs).not.toContain('HOST_COMPAT_TABLE');
    expect(indexJs).not.toContain(HOST_COMPAT_TABLE.packages.zod!.z!);

    const hostCompatJson = JSON.parse(
      await readTarEntryText(packed1.tarballPath, 'package/host-compat.json'),
    ) as HostCompatTable;
    expect(hostCompatJson.packages['@floway-dev/upstream']?.UpstreamModel).toMatch(/^[0-9a-f]{10}$/);
    expect(hostCompatJson.packages.zod?.z).toBe(HOST_COMPAT_TABLE.packages.zod!.z);

    const packagedTsconfig = JSON.parse(
      await readTarEntryText(packed1.tarballPath, 'package/tsconfig.json'),
    ) as {
      readonly compilerOptions: {
        readonly exactOptionalPropertyTypes: boolean;
        readonly paths: Record<string, string[]>;
      };
    };
    expect(packagedTsconfig.compilerOptions.exactOptionalPropertyTypes).toBe(true);

    const allowedFlowayPaths = new Set<string>([
      ...HOST_SERVER_MODULE_SPECIFIERS.filter(spec => spec.startsWith('@floway-dev/')),
      ...HOST_WEB_MODULE_SPECIFIERS.filter(spec => spec.startsWith('@floway-dev/')),
      '@floway-dev/plugin-sdk',
    ]);
    const actualFlowayPaths = Object.keys(packagedTsconfig.compilerOptions.paths)
      .filter(spec => spec.startsWith('@floway-dev/'));
    expect(actualFlowayPaths.sort()).toEqual([...allowedFlowayPaths].sort());
  }, 120_000);

  test('typechecks, builds, and verifies a real pipelineStages plugin archive against the packed SDK tarball', async () => {
    const stagePluginDir = join(pluginDir, 'stage-plugin');
    mkdirSync(stagePluginDir, { recursive: true });
    writeFileSync(
      join(stagePluginDir, 'tsconfig.json'),
      JSON.stringify({
        extends: '@floway-dev/plugin-sdk/tsconfig.json',
        include: ['floway.plugin.ts', 'src/**/*.ts'],
      }),
      'utf8',
    );
    await writeAcmeRequestGuardPlugin(stagePluginDir);
    writeFileSync(
      join(stagePluginDir, 'src/server/type-probe.ts'),
      [
        "import { gatewayHttpError, gatewayOperationError, protocolError, type GatewayServices, type InboundHttpResponse, type InboundHttpResponseValue, type InboundProtocolResponse, type PluginPipelineStep } from '@floway-dev/gateway-data-plane/pipeline-stages';",
        "import { defineStep, required, service } from '@floway-dev/pipeline';",
        "import type { PipelineStagePluginContext, ServerPluginContext } from '@floway-dev/plugin-sdk';",
        "import { openaiErrorBody } from '@floway-dev/protocols/common';",
        '',
        'export type ProbeResponseSlot = InboundHttpResponse[\'inbound.http.response\'];',
        'export type ProbeServerHasStageAndStorage = ServerPluginContext[\'registerPipelineStage\'] & ((id: string, step: Parameters<PipelineStagePluginContext[\'registerPipelineStage\']>[1]) => void);',
        'export type ProbeStageContextHasKv = PipelineStagePluginContext[\'kv\'];',
        'export const probeShortCircuit = (): InboundProtocolResponse =>',
        "  protocolError(503, openaiErrorBody('probe', 'server_error'));",
        'export const probeGatewayError = (): InboundProtocolResponse =>',
        "  gatewayOperationError(429, 'rate limited', [['retry-after', '10']]);",
        'export const probeStep: PluginPipelineStep = defineStep({',
        "  name: 'acme.request-guard:probe',",
        '  services: service<GatewayServices>(),',
        '  shortCircuit: { \'inbound.http.response\': required<InboundHttpResponseValue>() },',
        '  execute: async () => ({',
        "    'inbound.http.response': gatewayHttpError(403, 'blocked'),",
        '  }),',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    await runInPluginDir('pnpm', ['exec', 'tsc', '-p', 'stage-plugin/tsconfig.json', '--noEmit']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'build', '--config', 'stage-plugin/floway.plugin.ts', '--out', 'stage-plugin/dist']);
    const stageArchivePath = join(stagePluginDir, 'dist', 'acme.request-guard-0.1.0.flwplg');
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'check', stageArchivePath]);

    const checkedStageArchive = await checkPluginArchive(new Uint8Array(readFileSync(stageArchivePath)));
    expect(checkedStageArchive.ok).toBe(true);
    expect(checkedStageArchive.manifest?.hostCompat.server?.['@floway-dev/gateway-data-plane/pipeline-stages']?.PluginPipelineStep).toBe(
      HOST_COMPAT_TABLE.packages['@floway-dev/gateway-data-plane/pipeline-stages']!.PluginPipelineStep,
    );
  }, 120_000);

  test('runs init -> typecheck (exactOptionalPropertyTypes + fluentComponents + storage) -> build -> check -> unified upload -> update-sdk outside the repo', async () => {
    // Running standalone CLI produces zero localStorage ExperimentalWarning.
    const helpRun = await runInPluginDir('pnpm', ['exec', 'floway-plugin', '--help']);
    expect(helpRun.stdout).toContain('Floway Plugin SDK CLI');
    expect(helpRun.stderr).not.toContain('localStorage');
    expect(helpRun.stderr).not.toContain('ExperimentalWarning');

    await runInPluginDir('pnpm', [
      'exec',
      'floway-plugin',
      'init',
      '.',
      '--id',
      'acme.e2e',
      '--kind',
      'acme-e2e',
      '--display-name',
      'Acme E2E',
      '--url',
      baseUrl,
      '--sdk-tarball',
      `file:${localTarballRel}`,
      '--force',
    ]);
    writeFileSync(join(pluginDir, '.env'), `FLOWAY_URL=${baseUrl}\nFLOWAY_ADMIN_KEY=${ADMIN_KEY}\n`, 'utf8');

    // Verify `exactOptionalPropertyTypes: true` passes with Fluent `Input` ref + optional undefined slot prop.
    writeFileSync(
      join(pluginDir, 'src/web/fluent-ref-check.tsx'),
      [
        "import { useRef } from 'react';",
        "import { fluentComponents } from '@floway-dev/web-winui';",
        '',
        'const { Input } = fluentComponents;',
        '',
        'export function FluentRefProbe({ suffix }: { suffix?: string }) {',
        '  const inputRef = useRef<HTMLInputElement>(null);',
        '  return <Input contentAfter={suffix} ref={inputRef} />;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    // Verify type-only stateful storage & unified context SDK surface compiles under strict TS and bundles into server/index.mjs.
    writeFileSync(
      join(pluginDir, 'src/server/storage-probe.ts'),
      [
        'import type {',
        '  PluginFileByteRange,',
        '  PluginFilePutOptions,',
        '  PluginFileReadOptions,',
        '  PluginFileStore,',
        '  PluginFileStreamEntry,',
        '  PluginKvCompareAndSetOptions,',
        '  PluginKvConditionalWriteResult,',
        '  PluginKvIncrementOptions,',
        '  PluginKvStore,',
        '  PluginServerContext,',
        '  PluginStorageListOptions,',
        '  PluginStorageListPage,',
        '  ServerPluginContext,',
        '  UpstreamPluginContext,',
        '  WebPluginContext,',
        "} from '@floway-dev/plugin-sdk';",
        '',
        'export type _WebContextCheck = WebPluginContext<unknown>;',
        '',
        'export const runStatefulStorageProbe = async (',
        '  ctx: ServerPluginContext<unknown> | PluginServerContext | UpstreamPluginContext<unknown>,',
        '): Promise<{ readonly count: number; readonly ledgerVersion: number; readonly snapshotCount: number }> => {',
        '  const kv: PluginKvStore = ctx.kv;',
        '  const files: PluginFileStore = ctx.files;',
        '  const incOpts: PluginKvIncrementOptions = { ttlMs: 60_000, ttlMode: \'create-only\' };',
        '  const casOpts: PluginKvCompareAndSetOptions = { ttlMs: null };',
        '  const listOpts: PluginStorageListOptions = { prefix: \'snapshots/\', cursor: \'snapshots/0\', limit: 10 };',
        '  const putOpts: PluginFilePutOptions = { contentType: \'application/json\', ttlMs: 60_000 };',
        '  const range: PluginFileByteRange = { offset: 0, length: 4 };',
        '  const readOpts: PluginFileReadOptions = { range };',
        '  const count = await kv.increment(\'window:default\', 1, incOpts);',
        '  let writeResult: PluginKvConditionalWriteResult = await kv.setIfAbsent(\'ledger:default\', { count });',
        '  if (!writeResult.ok) {',
        '    const existing = await kv.get<{ count: number }>(\'ledger:default\');',
        '    if (existing !== null) {',
        '      writeResult = await kv.compareAndSet(\'ledger:default\', existing.version, { count }, casOpts);',
        '    }',
        '  }',
        '  await files.putStream(\'snapshots/latest.json\', new ReadableStream<Uint8Array>({',
        '    start(controller) {',
        '      controller.enqueue(new TextEncoder().encode(JSON.stringify({ count })));',
        '      controller.close();',
        '    },',
        '  }), putOpts);',
        '  await files.head(\'snapshots/latest.json\');',
        '  await files.get(\'snapshots/latest.json\', readOpts);',
        '  const streamed: PluginFileStreamEntry | null = await files.getStream(\'snapshots/latest.json\', readOpts);',
        '  if (streamed !== null) await streamed.body.cancel();',
        '  const snapshots: PluginStorageListPage<{ readonly key: string }> = await files.list(listOpts);',
        '  return {',
        '    count,',
        '    ledgerVersion: writeResult.ok ? writeResult.version : 0,',
        '    snapshotCount: snapshots.items.length,',
        '  };',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    const serverEntryPath = join(pluginDir, 'src/server/index.ts');
    const serverEntrySrc = readFileSync(serverEntryPath, 'utf8');
    writeFileSync(
      serverEntryPath,
      `import { runStatefulStorageProbe } from './storage-probe.ts';\n${serverEntrySrc.replace(
        'export const setup = (ctx: ServerPluginContext<AnyUpstreamControlPlaneRegistration>): void => {\n  ctx.registerUpstream(controlPlaneRegistration);\n};',
        [
          'let probeRunner: (() => Promise<unknown>) | null = null;',
          '',
          'export const setup = (ctx: ServerPluginContext<AnyUpstreamControlPlaneRegistration>): void => {',
          '  probeRunner = () => runStatefulStorageProbe(ctx);',
          '  void probeRunner;',
          '  ctx.registerUpstream(controlPlaneRegistration);',
          '};',
        ].join('\n'),
      )}`,
      'utf8',
    );

    const sdkConstCheck = await runInPluginDir('node', [
      '-e',
      "import('@floway-dev/plugin-sdk').then(m => console.log(JSON.stringify([m.PLUGIN_STORAGE_MAX_KEY_LENGTH, m.PLUGIN_STORAGE_DEFAULT_LIST_LIMIT, m.PLUGIN_STORAGE_MAX_LIST_LIMIT, m.PLUGIN_KV_MAX_VALUE_BYTES])))",
    ]);
    expect(JSON.parse(sdkConstCheck.stdout.trim())).toEqual([
      PLUGIN_STORAGE_MAX_KEY_LENGTH,
      PLUGIN_STORAGE_DEFAULT_LIST_LIMIT,
      PLUGIN_STORAGE_MAX_LIST_LIMIT,
      PLUGIN_KV_MAX_VALUE_BYTES,
    ]);

    await runInPluginDir('pnpm', ['exec', 'tsc', '--noEmit']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'build']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'check']);
    const builtArchivePath = join(pluginDir, 'dist', 'acme.e2e-0.1.0.flwplg');
    const checkedArchive = await checkPluginArchive(new Uint8Array(readFileSync(builtArchivePath)));
    expect(checkedArchive.ok).toBe(true);
    expect(checkedArchive.manifest?.hostCompat.server?.['@floway-dev/gateway-plugins-shared']).toEqual(
      expect.objectContaining({
        PluginBaseContext: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginBaseContext,
        PluginFileStore: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginFileStore,
        PluginKvStore: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginKvStore,
        PluginModule: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginModule,
        PluginServerContext: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginServerContext,
      }),
    );
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'upload', '--dry-run']);

    mkdirSync(join(pluginDir, 'src/meta-server'), { recursive: true });
    writeFileSync(
      join(pluginDir, 'floway.plugin.meta.ts'),
      [
        "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
        '',
        'export default defineFlowayPlugin({',
        "  id: 'acme.vendor-enricher',",
        "  name: { en: 'Acme Vendor Enricher', 'zh-Hans': 'Acme 供应商元数据' },",
        "  version: '0.1.0',",
        "  description: 'Enriches Acme custom upstream model metadata and pricing',",
        '  contributions: {',
        '    customModelMetadata: {},',
        '  },',
        "  server: { entry: './src/meta-server/index.ts' },",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(pluginDir, 'src/meta-server/index.ts'),
      [
        'import type {',
        '  CustomModelMetadataContext,',
        '  CustomModelMetadataEnricher,',
        '  CustomModelMetadataEntry,',
        '  ServerPluginContext,',
        "} from '@floway-dev/plugin-sdk';",
        "import { parseNonNegativeDecimalString, tokenBasePricing } from '@floway-dev/pricing';",
        "import { isRecord, reconcileGenerationForEndpoints } from '@floway-dev/upstream-shared';",
        '',
        'const enrichCatalog: CustomModelMetadataEnricher = async (',
        '  entries: readonly CustomModelMetadataEntry[],',
        '  ctx: CustomModelMetadataContext,',
        ') => {',
        '  const _signal: AbortSignal = ctx.signal;',
        '  void _signal;',
        '  const cached = await ctx.kv.get<Record<string, string>>(`names:${ctx.upstreamId}`);',
        '  if (cached === null) {',
        '    await ctx.kv.set(`names:${ctx.upstreamId}`, {}, { ttlMs: 60_000 });',
        '  }',
        '  return entries.map(({ model, rawItem }) => {',
        "    const promptPer1m = isRecord(rawItem) && typeof rawItem.prompt_per_1m === 'string'",
        "      ? parseNonNegativeDecimalString(rawItem.prompt_per_1m, 'prompt_per_1m')",
        '      : undefined;',
        "    const generation = model.kind === 'generation'",
        '      ? reconcileGenerationForEndpoints(',
        "          { ...model.generation, modalities: { input: ['text', 'image'], output: ['text'] } },",
        '          model.endpoints,',
        '        )',
        '      : undefined;',
        '    const cachedName = cached?.value[model.upstreamModelId];',
        '    return {',
        '      ...model,',
        '      ...(cachedName !== undefined ? { display_name: cachedName } : {}),',
        '      ...(promptPer1m !== undefined ? { pricing: tokenBasePricing({ input_tokens: promptPer1m }) } : {}),',
        '      ...(generation !== undefined ? { generation } : {}),',
        '    };',
        '  });',
        '};',
        '',
        'export const setup = (ctx: ServerPluginContext): void => {',
        '  ctx.registerCustomModelMetadata(enrichCatalog);',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(pluginDir, 'tsconfig.meta.json'),
      JSON.stringify({
        extends: '@floway-dev/plugin-sdk/tsconfig.json',
        include: ['floway.plugin.meta.ts', 'src/meta-server/**/*.ts'],
      }, null, 2),
      'utf8',
    );
    await runInPluginDir('pnpm', ['exec', 'tsc', '-p', 'tsconfig.meta.json', '--noEmit']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'build', '--config', './floway.plugin.meta.ts', '--out', './dist-meta']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'check', './dist-meta/acme.vendor-enricher-0.1.0.flwplg']);
    const checkedMetaArchive = await checkPluginArchive(
      new Uint8Array(readFileSync(join(pluginDir, 'dist-meta/acme.vendor-enricher-0.1.0.flwplg'))),
    );
    expect(checkedMetaArchive.ok).toBe(true);
    expect(checkedMetaArchive.manifest?.hostCompat.server?.['@floway-dev/upstream-custom-shared']).toEqual({
      CustomModelMetadataContext: HOST_COMPAT_TABLE.packages['@floway-dev/upstream-custom-shared']!.CustomModelMetadataContext,
      CustomModelMetadataEnricher: HOST_COMPAT_TABLE.packages['@floway-dev/upstream-custom-shared']!.CustomModelMetadataEnricher,
      CustomModelMetadataEntry: HOST_COMPAT_TABLE.packages['@floway-dev/upstream-custom-shared']!.CustomModelMetadataEntry,
    });

    // Unified idempotent upload: first call installs (201), second call updates (200) via the exact same command.
    const firstUpload = await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'upload']);
    expect(firstUpload.stdout).toContain('Installed acme.e2e@0.1.0');
    expect(installedPlugins.get('acme.e2e')?.version).toBe('0.1.0');

    const secondUpload = await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'upload']);
    expect(secondUpload.stdout).toContain('Updated acme.e2e@0.1.0');

    const sdkOut3 = makeTempDir('floway-sdk-out-3-');
    const packed3 = await packSdkDistribution({
      outDir: sdkOut3,
      commit: '9999888877776666',
      generatedAt: FIXED_TIMESTAMP,
    });
    activeSdkDir = sdkOut3;

    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'update-sdk']);
    expect(existsSync(join(pluginDir, '.floway', packed1.meta.filename))).toBe(false);
    expect(existsSync(join(pluginDir, '.floway', packed3.meta.filename))).toBe(true);
    expect(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).devDependencies['@floway-dev/plugin-sdk']).toBe(
      `file:./.floway/${packed3.meta.filename}`,
    );

    const cronDir = join(pluginDir, 'cron-plugin');
    mkdirSync(join(cronDir, 'src/server'), { recursive: true });
    writeFileSync(
      join(cronDir, 'tsconfig.json'),
      JSON.stringify({
        extends: '@floway-dev/plugin-sdk/tsconfig.json',
        include: ['floway.plugin.ts', 'src'],
      }, null, 2),
      'utf8',
    );
    writeFileSync(
      join(cronDir, 'floway.plugin.ts'),
      [
        "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
        '',
        'export default defineFlowayPlugin({',
        "  id: 'acme.snapshot-cron',",
        "  name: 'Acme Snapshot Cron',",
        "  version: '0.1.0',",
        "  description: 'Rolls up pending KV events into JSON digests.',",
        '  contributions: {',
        '    scheduledJobs: [',
        "      { id: 'acme.snapshot-cron:rollup-digest', intervalMs: 600_000 },",
        '    ],',
        '  },',
        "  server: { entry: './src/server/index.ts' },",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(cronDir, 'src/server/index.ts'),
      [
        "import { z } from 'zod';",
        "import type { ScheduledJobRunContext, ServerPluginContext } from '@floway-dev/plugin-sdk';",
        '',
        'const eventSchema = z.object({ weight: z.number().finite() });',
        '',
        'const runRollup = async (runCtx: ScheduledJobRunContext): Promise<void> => {',
        '  if (runCtx.signal.aborted) return;',
        "  const { items: entries } = await runCtx.kv.list({ prefix: 'pending:' });",
        '  let totalWeight = 0;',
        '  for (const entry of entries) {',
        '    const parsed = eventSchema.safeParse(entry.value);',
        '    if (parsed.success) totalWeight += parsed.data.weight;',
        '    await runCtx.kv.delete(entry.key);',
        '  }',
        "  const runs = await runCtx.kv.increment('stats:runs', 1);",
        "  await runCtx.files.put('digests/latest.json', JSON.stringify({",
        '    pluginId: runCtx.pluginId,',
        '    runs,',
        '    totalWeight,',
        '    location: runCtx.runtimeLocation,',
        "  }), { contentType: 'application/json', ttlMs: 86_400_000 });",
        '};',
        '',
        'export const setup = (ctx: ServerPluginContext): void => {',
        "  ctx.registerScheduledJob('acme.snapshot-cron:rollup-digest', runRollup);",
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    await runInPluginDir('pnpm', ['exec', 'tsc', '-p', 'cron-plugin/tsconfig.json', '--noEmit']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'build', '--config', 'cron-plugin/floway.plugin.ts', '--out', 'cron-plugin/dist']);
    const cronArchive = 'cron-plugin/dist/acme.snapshot-cron-0.1.0.flwplg';
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'check', cronArchive]);
    const cronDryRun = await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'upload', cronArchive, '--dry-run']);
    expect(cronDryRun.stdout).toContain('acme.snapshot-cron');

    expect(serverRequests.filter(req => req === 'POST /api/plugins/validate')).toHaveLength(2);
    expect(serverRequests.filter(req => req === 'POST /api/plugins')).toHaveLength(2);

    const opsDir = join(pluginDir, 'ops-console');
    mkdirSync(join(opsDir, 'src/server'), { recursive: true });
    mkdirSync(join(opsDir, 'src/web/locales'), { recursive: true });
    writeFileSync(
      join(opsDir, 'tsconfig.json'),
      JSON.stringify({
        extends: '@floway-dev/plugin-sdk/tsconfig.json',
        include: ['floway.plugin.ts', 'src'],
      }, null, 2),
      'utf8',
    );
    writeFileSync(
      join(opsDir, 'floway.plugin.ts'),
      [
        "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
        '',
        'export default defineFlowayPlugin({',
        "  id: 'acme.ops-console',",
        "  name: 'Ops Console',",
        "  version: '0.1.0',",
        "  description: 'Operational notes backed by scoped KV',",
        '  contributions: {',
        "    controlRoutes: { auth: 'admin' },",
        "    panel: { title: { en: 'Ops Console', 'zh-Hans': '运维控制台' } },",
        '  },',
        "  server: { entry: './src/server/index.ts' },",
        '  web: {',
        "    entry: './src/web/index.tsx',",
        '    locales: {',
        "      en: './src/web/locales/en.ts',",
        "      'zh-Hans': './src/web/locales/zh-Hans.ts',",
        '    },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(opsDir, 'src/server/index.ts'),
      [
        "import { Hono } from 'hono';",
        "import type { PluginControlRoutesVars, ServerPluginContext } from '@floway-dev/plugin-sdk';",
        '',
        'export const createRoutes = (ctx: ServerPluginContext) =>',
        '  new Hono<{ Variables: PluginControlRoutesVars }>()',
        "    .get('/status', async c => {",
        "      const { user, authMethod } = c.get('auth');",
        "      const note = await ctx.kv.get<{ text: string }>('note');",
        '      return c.json({ operator: user.username, authMethod, text: note?.value.text ?? \'\', version: note?.version ?? 0 });',
        '    })',
        "    .post('/note', async c => {",
        '      const body = await c.req.json<{ text: string; expectedVersion?: number }>();',
        '      const result = body.expectedVersion === undefined || body.expectedVersion === 0',
        "        ? await ctx.kv.setIfAbsent('note', { text: body.text })",
        "        : await ctx.kv.compareAndSet('note', body.expectedVersion, { text: body.text });",
        "      if (!result.ok) return c.json({ error: 'Version conflict' }, 409);",
        '      return c.json({ version: result.version });',
        '    });',
        '',
        'export type OpsConsoleApp = ReturnType<typeof createRoutes>;',
        '',
        'export const setup = (ctx: ServerPluginContext): void => {',
        '  ctx.registerControlRoutes(createRoutes(ctx));',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(opsDir, 'src/web/locales/en.ts'),
      [
        'export default {',
        "  cardTitle: 'Operations Note',",
        "  versionSummary: 'Revision {{version, number}} by {{operator}}',",
        "  save: 'Save',",
        '} as const;',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(opsDir, 'src/web/locales/zh-Hans.ts'),
      [
        'export default {',
        "  cardTitle: '运维备注',",
        "  versionSummary: '由 {{operator}} 保存的第 {{version, number}} 版',",
        "  save: '保存',",
        '} as const;',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(opsDir, 'src/web/index.tsx'),
      [
        "import { hc } from 'hono/client';",
        "import { useMemo, useState } from 'react';",
        '',
        "import type { PluginPanelLoadContext, PluginPanelProps, WebPluginContext } from '@floway-dev/plugin-sdk';",
        "import { createTypedTranslation, pluginLocaleNamespace, type FlattenCatalog } from '@floway-dev/web-i18n';",
        "import { SettingsCard } from '@floway-dev/web-ui';",
        "import { Button } from '@floway-dev/web-winui';",
        "import type { OpsConsoleApp } from '../server/index.ts';",
        "import type localeEn from './locales/en.ts';",
        '',
        'interface OpsStatusData {',
        '  readonly operator: string;',
        '  readonly version: number;',
        '}',
        '',
        'const { useTranslation } = createTypedTranslation<FlattenCatalog<typeof localeEn>>(',
        "  pluginLocaleNamespace('acme.ops-console'),",
        ');',
        '',
        'const loadOpsStatus = async ({ apiBase, fetch, signal }: PluginPanelLoadContext): Promise<OpsStatusData> => {',
        '  const client = hc<OpsConsoleApp>(apiBase, { fetch });',
        '  const res = await client.status.$get(undefined, { init: { signal } });',
        '  if (!res.ok) throw new Error(`HTTP ${res.status}`);',
        '  const data = await res.json();',
        '  return { operator: data.operator, version: data.version };',
        '};',
        '',
        'function OpsConsolePanel({ apiBase, fetch, initialData }: PluginPanelProps<OpsStatusData>) {',
        '  const { t } = useTranslation();',
        '  const client = useMemo(() => hc<OpsConsoleApp>(apiBase, { fetch }), [apiBase, fetch]);',
        '  const [state, setState] = useState(initialData);',
        '',
        '  return (',
        '    <>',
        '      <SettingsCard',
        '        action={',
        "          <Button onClick={() => void client.note.$post(undefined, { init: { body: JSON.stringify({ text: 'ready', expectedVersion: state.version }), headers: { 'content-type': 'application/json' } } }).then(async res => {",
        '            if (res.ok) {',
        '              const updated = await res.json() as { version: number };',
        '              setState(prev => ({ ...prev, version: updated.version }));',
        '            }',
        '          })}>',
        "            {t('save')}",
        '          </Button>',
        '        }',
        "        description={t('versionSummary', { operator: state.operator, version: state.version })}",
        "        header={t('cardTitle')}",
        '      />',
        '    </>',
        '  );',
        '}',
        '',
        'export const setup = (ctx: WebPluginContext): void => {',
        '  ctx.registerPanel({ load: loadOpsStatus, component: OpsConsolePanel });',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    await runInPluginDir('pnpm', ['exec', 'tsc', '-p', './ops-console/tsconfig.json', '--noEmit']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'build', '--config', './ops-console/floway.plugin.ts', '--out', './ops-console/dist']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'check', './ops-console/dist/acme.ops-console-0.1.0.flwplg']);
    const opsArchive = await checkPluginArchive(
      new Uint8Array(readFileSync(join(opsDir, 'dist', 'acme.ops-console-0.1.0.flwplg'))),
    );
    expect(opsArchive.ok).toBe(true);
    expect(opsArchive.manifest?.hostCompat.server?.['@floway-dev/gateway-plugins-shared']).toEqual(
      expect.objectContaining({
        PluginControlRoutesAuth: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginControlRoutesAuth,
        PluginControlRoutesAuthMethod: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginControlRoutesAuthMethod,
        PluginControlRoutesUser: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginControlRoutesUser,
        PluginControlRoutesVars: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginControlRoutesVars,
      }),
    );
    expect(opsArchive.manifest?.hostCompat.web?.['@floway-dev/gateway-plugins-shared']).toEqual(
      expect.objectContaining({
        PluginPanelFetch: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginPanelFetch,
        PluginPanelLoadContext: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginPanelLoadContext,
        PluginPanelLoader: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginPanelLoader,
        PluginPanelProps: HOST_COMPAT_TABLE.packages['@floway-dev/gateway-plugins-shared']!.PluginPanelProps,
      }),
    );

    const curatorDir = join(pluginDir, 'curator-plugin');
    mkdirSync(join(curatorDir, 'src/server'), { recursive: true });
    writeFileSync(
      join(curatorDir, 'tsconfig.json'),
      JSON.stringify({
        extends: '@floway-dev/plugin-sdk/tsconfig.json',
        include: ['floway.plugin.ts', 'src/**/*.ts'],
      }, null, 2),
      'utf8',
    );
    writeFileSync(
      join(curatorDir, 'floway.plugin.ts'),
      [
        "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
        '',
        'export default defineFlowayPlugin({',
        "  id: 'acme.catalog-curator',",
        "  name: 'Acme Catalog Curator',",
        "  version: '0.1.0',",
        "  description: 'Multi-tenant model catalog curation and Acme discovery feed',",
        "  author: 'Acme',",
        '  contributions: {',
        '    modelsCatalog: {',
        "      transforms: [{ id: 'acme.catalog-curator:tenant-transform', order: 10 }],",
        "      formatters: [{ id: 'acme.catalog-curator:acme-feed', order: 10 }],",
        '    },',
        '  },',
        "  server: { entry: './src/server/index.ts' },",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(curatorDir, 'src/server/index.ts'),
      [
        'import type {',
        '  CatalogUpstreamMeta,',
        '  ModelsCatalogApiKey,',
        '  ModelsCatalogContribution,',
        '  ModelsCatalogEntry,',
        '  ModelsCatalogFormatter,',
        '  ModelsCatalogPluginContext,',
        '  ModelsCatalogRequestContext,',
        '  ModelsCatalogTransform,',
        '  ModelsCatalogUser,',
        '  PluginServerContext,',
        '  PublicModel,',
        '  PublicModelAliasedFrom,',
        '  ServerPluginContext,',
        '  UpstreamModel,',
        "} from '@floway-dev/plugin-sdk';",
        '',
        'const isLiteTier = (ctx: ModelsCatalogRequestContext): boolean =>',
        "  ctx.headers.get('x-acme-tier')?.trim().toLowerCase() === 'lite'",
        "  || ctx.url.searchParams.get('tier')?.trim().toLowerCase() === 'lite';",
        '',
        'const isRestrictedInLiteTier = (model: Readonly<PublicModel>): boolean => {',
        '  const normalizedId = model.id.toLowerCase();',
        "  return normalizedId.includes('pro') || normalizedId.includes('ultra');",
        '};',
        '',
        'const formatAliasCount = (aliasedFrom: PublicModelAliasedFrom | undefined): number =>',
        '  aliasedFrom?.targets.length ?? 0;',
        '',
        'const describeContribution = (contribution: ModelsCatalogContribution): { upstream: string; upstreamModelId: string } => {',
        '  const meta: CatalogUpstreamMeta = contribution.upstream;',
        '  const rawModel: Readonly<UpstreamModel> = contribution.model;',
        '  return { upstream: `${meta.kind}:${meta.name}`, upstreamModelId: rawModel.upstreamModelId };',
        '};',
        '',
        'const applyLabelPrefix = (entry: ModelsCatalogEntry, prefix: string): ModelsCatalogEntry => ({',
        '  ...entry,',
        '  model: {',
        '    ...entry.model,',
        '    display_name: `${prefix}${entry.model.display_name}`,',
        '  },',
        '});',
        '',
        'const describeCaller = (user: ModelsCatalogUser, apiKey: ModelsCatalogApiKey) => ({',
        '  tenant: user.username,',
        '  apiKeyId: apiKey.id,',
        '});',
        '',
        'const tenantTransform: ModelsCatalogTransform = async (entries, ctx) => {',
        '  if (ctx.signal.aborted) return entries;',
        "  await ctx.kv.increment('transform-count');",
        '  const lite = isLiteTier(ctx);',
        "  const labelPrefix = ctx.headers.get('x-acme-label-prefix');",
        '  const hasPrefix = labelPrefix !== null && labelPrefix.length > 0;',
        '  if (!lite && !hasPrefix) return entries;',
        '  const filtered = lite ? entries.filter(entry => !isRestrictedInLiteTier(entry.model)) : entries;',
        '  return hasPrefix ? filtered.map(entry => applyLabelPrefix(entry, labelPrefix)) : filtered;',
        '};',
        '',
        'const acmeFeedFormatter: ModelsCatalogFormatter = {',
        '  match: ctx =>',
        "    ctx.headers.get('x-acme-catalog-format')?.trim().toLowerCase() === 'v1'",
        "    || ctx.url.searchParams.get('format')?.trim().toLowerCase() === 'acme-v1',",
        '  format: async (entries: readonly ModelsCatalogEntry[], ctx: ModelsCatalogRequestContext): Promise<Response> => {',
        "    const banner = await ctx.files.get('banner.txt');",
        "    const generationEntries = entries.filter(entry => entry.model.kind === 'generation');",
        '    const payload = {',
        "      schema: 'acme.catalog.v1',",
        '      pluginId: ctx.pluginId,',
        '      aborted: ctx.signal.aborted,',
        '      banner: banner ? new TextDecoder().decode(banner.data) : null,',
        '      ...describeCaller(ctx.user, ctx.apiKey),',
        '      total: generationEntries.length,',
        '      models: generationEntries.map(({ model, contributions }) => ({',
        '        id: model.id,',
        '        label: model.display_name,',
        '        contextWindow: model.limits.max_context_window_tokens ?? null,',
        '        aliasTargets: formatAliasCount(model.aliasedFrom),',
        '        contributions: contributions.map(describeContribution),',
        '      })),',
        '    };',
        '    return new Response(JSON.stringify(payload), {',
        '      status: 200,',
        '      headers: {',
        "        'content-type': 'application/json; charset=utf-8',",
        "        'x-acme-curator': 'active',",
        '      },',
        '    });',
        '  },',
        '};',
        '',
        'const assertServerContextAssignable = (ctx: ServerPluginContext): ModelsCatalogPluginContext => ctx;',
        'const assertRequestContextServerAssignable = (ctx: ModelsCatalogRequestContext): PluginServerContext => ctx;',
        'void assertServerContextAssignable;',
        'void assertRequestContextServerAssignable;',
        '',
        'export const setup = (ctx: ModelsCatalogPluginContext): void => {',
        "  ctx.registerModelsTransform('acme.catalog-curator:tenant-transform', tenantTransform);",
        "  ctx.registerModelsFormatter('acme.catalog-curator:acme-feed', acmeFeedFormatter);",
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    await runInPluginDir('pnpm', ['exec', 'tsc', '-p', 'curator-plugin/tsconfig.json', '--noEmit']);
    await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'build', '--config', 'curator-plugin/floway.plugin.ts', '--out', 'curator-plugin/dist']);
    const curatorArchive = 'curator-plugin/dist/acme.catalog-curator-0.1.0.flwplg';
    const curatorCheck = await runInPluginDir('pnpm', ['exec', 'floway-plugin', 'check', curatorArchive]);
    expect(curatorCheck.stdout).toContain('acme.catalog-curator');
    const checkedCurator = await checkPluginArchive(new Uint8Array(readFileSync(join(pluginDir, curatorArchive))));
    expect(checkedCurator.ok).toBe(true);
    expect(checkedCurator.manifest?.hostCompat.server?.['@floway-dev/gateway-data-plane/models-catalog']).toEqual(
      HOST_COMPAT_TABLE.packages['@floway-dev/gateway-data-plane/models-catalog'],
    );
  }, 180_000);
});
