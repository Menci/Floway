import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build as viteBuild } from 'vite';

import { createDeterministicTgz, type TarEntry } from './tar.ts';
import {
  HOST_COMPAT_TABLE,
  HOST_CONTRACT_EPOCH,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
  isValidPluginSdkTarballFilename,
  parsePluginSdkMeta,
  type PluginSdkMeta,
} from '@floway-dev/gateway-plugins-shared';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const DEFAULT_SDK_OUT_REL = 'web/app/dist/client/api/plugins/sdk';

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const toPosix = (value: string): string => value.replaceAll('\\', '/');

interface WorkspacePackageInfo {
  readonly name: string;
  readonly dir: string;
  readonly exports: Readonly<Record<string, unknown>>;
}

const WORKSPACE_ROOT_DIRS = ['libs', 'upstreams', 'gateway', 'web', 'tools'] as const;

const scanWorkspacePackages = (repoRoot: string): readonly WorkspacePackageInfo[] => {
  const results: WorkspacePackageInfo[] = [];

  const inspectDir = (dir: string, depth: number): void => {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        exports?: Record<string, unknown>;
      };
      if (pkg.name?.startsWith('@floway-dev/')) {
        results.push({
          name: pkg.name,
          dir,
          exports: pkg.exports ?? {},
        });
      }
    }
    if (depth >= 2) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
        continue;
      }
      inspectDir(join(dir, entry.name), depth + 1);
    }
  };

  for (const rootName of WORKSPACE_ROOT_DIRS) {
    const rootDir = join(repoRoot, rootName);
    if (existsSync(rootDir)) inspectDir(rootDir, 0);
  }

  return results.sort((a, b) => compareCodeUnits(a.name, b.name));
};

const extractExportPath = (entry: unknown): string | null => {
  if (typeof entry === 'string') return entry;
  if (typeof entry === 'object' && entry !== null) {
    const rec = entry as Record<string, unknown>;
    for (const key of ['types', 'import', 'default']) {
      const candidate = rec[key];
      if (typeof candidate === 'string') return candidate;
      if (typeof candidate === 'object' && candidate !== null) {
        const nested = extractExportPath(candidate);
        if (nested !== null) return nested;
      }
    }
  }
  return null;
};

interface ExternalPackageSpec {
  readonly pkgName: string;
  readonly searchBase: string;
  readonly bundledRuntime?: boolean;
}

const PACKAGED_SDK_EXTERNAL_DEPS: readonly ExternalPackageSpec[] = [
  { pkgName: 'acorn', searchBase: 'gateway/plugins/runtime', bundledRuntime: true },
  { pkgName: 'fflate', searchBase: 'tools/plugin-sdk', bundledRuntime: true },
  { pkgName: 'oxc-parser', searchBase: 'tools/plugin-sdk', bundledRuntime: true },
  { pkgName: 'unocss', searchBase: 'tools/plugin-sdk', bundledRuntime: true },
  { pkgName: 'vite', searchBase: 'tools/plugin-sdk', bundledRuntime: true },
  { pkgName: 'zod', searchBase: 'tools/plugin-sdk', bundledRuntime: true },
  // Host type packages referenced by emitted .d.ts files & user plugins
  { pkgName: '@fluentui/react-components', searchBase: 'web/app' },
  { pkgName: '@types/react', searchBase: 'web/app' },
  { pkgName: '@types/react-dom', searchBase: 'web/app' },
  { pkgName: 'hono', searchBase: 'gateway/plugins/runtime' },
  { pkgName: 'i18next', searchBase: 'web/app' },
  { pkgName: 'imask', searchBase: 'web/ui' },
  { pkgName: 'react', searchBase: 'web/app' },
  { pkgName: 'react-dom', searchBase: 'web/app' },
  { pkgName: 'react-hook-form', searchBase: 'web/app' },
  { pkgName: 'react-markdown', searchBase: 'web/app' },
  { pkgName: 'react-router', searchBase: 'web/app' },
  { pkgName: 'remark-gfm', searchBase: 'web/ui' },
];

interface InstalledPackageJson {
  readonly version: string;
  readonly types?: string;
  readonly exports?: Record<string, unknown>;
}

const readInstalledPackageJson = (
  repoRoot: string,
  searchBase: string,
  pkgName: string,
): InstalledPackageJson => {
  const pkgPath = resolve(repoRoot, searchBase, 'node_modules', pkgName, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error(`Could not locate installed package.json for "${pkgName}" at "${pkgPath}".`);
  }
  return JSON.parse(readFileSync(pkgPath, 'utf8')) as InstalledPackageJson;
};

const resolveThirdPartyTypeSubpath = (
  installedPackages: ReadonlyMap<string, InstalledPackageJson>,
  pkgName: string,
  subpath: string,
): string => {
  const pkg = installedPackages.get(pkgName);
  if (pkg === undefined) {
    throw new Error(`Package "${pkgName}" is missing from PACKAGED_SDK_EXTERNAL_DEPS.`);
  }
  const fromExports = pkg.exports ? extractExportPath(pkg.exports[subpath]) : null;
  const rel = fromExports ?? (subpath === '.' ? (pkg.types ?? './index.d.ts') : null);
  if (rel === null) {
    throw new Error(`Could not determine type entry for "${pkgName}" subpath "${subpath}".`);
  }
  return `../../${pkgName}/${rel.replace(/^\.\//, '')}`;
};

const resolveGitCommit = (repoRoot: string, explicitCommit?: string): string => {
  const raw = (explicitCommit ?? process.env.FLOWAY_COMMIT ?? '').trim();
  if (raw.length > 0) return raw;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '00000000';
  }
};

const collectFilesRecursive = (
  dir: string,
  basePrefix: string,
  out: TarEntry[],
): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    const tarName = `${basePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectFilesRecursive(abs, tarName, out);
    } else if (entry.isFile()) {
      out.push({
        name: tarName,
        data: new Uint8Array(readFileSync(abs)),
        mode: 0o644,
      });
    }
  }
};

const bundleStandaloneModule = async (params: {
  readonly repoRoot: string;
  readonly entryPath: string;
  readonly fileName: string;
  readonly externalPackages: ReadonlySet<string>;
  readonly banner?: string;
}): Promise<string> => {
  const output = await viteBuild({
    configFile: false,
    logLevel: 'silent',
    mode: 'production',
    root: resolve(params.repoRoot, 'tools/plugin-sdk'),
    resolve: {
      conditions: ['node', 'import', 'module', 'default'],
    },
    build: {
      write: false,
      target: 'node22',
      minify: false,
      sourcemap: false,
      ssr: true,
      rolldownOptions: {
        cwd: params.repoRoot,
        input: params.entryPath,
        external: id => {
          if (id.startsWith('node:') || isBuiltin(id)) return true;
          for (const pkg of params.externalPackages) {
            if (id === pkg || id.startsWith(`${pkg}/`)) return true;
          }
          return false;
        },
        output: {
          format: 'es',
          entryFileNames: params.fileName,
          codeSplitting: false,
          ...(params.banner !== undefined ? { banner: params.banner } : {}),
        },
      },
    },
  });

  const rollupOutputs = Array.isArray(output) ? output : [output];
  const chunks = rollupOutputs.flatMap(item =>
    'output' in item ? item.output.filter(entry => entry.type === 'chunk') : []);
  if (chunks.length !== 1) {
    throw new Error(`Expected 1 chunk when bundling ${params.fileName}, got ${chunks.length}.`);
  }
  return chunks[0]!.code;
};

export interface PackSdkOptions {
  readonly repoRoot?: string;
  readonly outDir?: string;
  readonly commit?: string;
  readonly generatedAt?: string;
}

export interface PackSdkResult {
  readonly outDir: string;
  readonly metaPath: string;
  readonly skillPath: string;
  readonly tarballPath: string;
  readonly meta: PluginSdkMeta;
  readonly tarballBytes: Uint8Array;
  readonly entryCount: number;
  readonly durationMs: number;
}

export const packSdkDistribution = async (
  options: PackSdkOptions = {},
): Promise<PackSdkResult> => {
  const startedAt = performance.now();
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const outDir = resolve(repoRoot, options.outDir ?? DEFAULT_SDK_OUT_REL);
  const commit = resolveGitCommit(repoRoot, options.commit);
  const commit8 = commit.slice(0, 8).toLowerCase().replace(/[^a-z0-9-]/g, '') || '00000000';
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const workspacePackages = scanWorkspacePackages(repoRoot);
  const whitelistedFlowaySpecifiers = new Set<string>(
    [...HOST_SERVER_MODULE_SPECIFIERS, ...HOST_WEB_MODULE_SPECIFIERS]
      .filter(spec => spec.startsWith('@floway-dev/')),
  );

  const emitPathsMap: Record<string, string[]> = {};
  const dtsSpecifiersToRelPath = new Map<string, string>();
  const entryFiles: string[] = [];

  for (const pkg of workspacePackages) {
    for (const [sub, exp] of Object.entries(pkg.exports)) {
      const rel = extractExportPath(exp);
      if (rel === null || (!rel.endsWith('.ts') && !rel.endsWith('.tsx'))) continue;
      const spec = sub === '.' ? pkg.name : `${pkg.name}/${sub.slice(2)}`;
      const absTarget = resolve(pkg.dir, rel);
      const repoRel = toPosix(relative(repoRoot, absTarget));
      emitPathsMap[spec] = [`./${repoRel}`];
      const dtsRel = repoRel.replace(/\.tsx?$/, '.d.ts');
      dtsSpecifiersToRelPath.set(spec, dtsRel);
      if (whitelistedFlowaySpecifiers.has(spec)) {
        entryFiles.push(absTarget);
      }
    }
  }

  for (const requiredSpec of whitelistedFlowaySpecifiers) {
    if (!dtsSpecifiersToRelPath.has(requiredSpec)) {
      throw new Error(`Whitelisted host specifier "${requiredSpec}" was not found in workspace exports.`);
    }
  }

  const standaloneEntryPath = resolve(repoRoot, 'tools/plugin-sdk/src/standalone-entry.ts');
  const standaloneCliPath = resolve(repoRoot, 'tools/plugin-sdk/src/standalone-cli.ts');
  entryFiles.push(standaloneEntryPath);

  const tempRoot = mkdtempSync(join(tmpdir(), 'floway-pack-sdk-'));
  const dtsOutDir = join(tempRoot, 'types');
  const tempTsconfigPath = join(repoRoot, `.floway-pack-sdk-${process.pid}.tsconfig.json`);

  try {
    writeFileSync(
      tempTsconfigPath,
      JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: {
          lib: ['ESNext', 'DOM', 'DOM.Iterable'],
          jsx: 'react-jsx',
          noEmit: false,
          emitDeclarationOnly: true,
          declaration: true,
          declarationMap: false,
          skipLibCheck: true,
          rootDir: '.',
          outDir: dtsOutDir,
          paths: emitPathsMap,
        },
        files: entryFiles.sort(),
        include: [],
      }),
      'utf8',
    );

    const tscBin = resolve(repoRoot, 'tools/plugin-sdk/node_modules/.bin/tsc');
    if (!existsSync(tscBin)) {
      throw new Error(`Could not locate tsc binary at "${tscBin}".`);
    }
    // TypeScript 7's parallel checkers can emit union branches in
    // non-deterministic order under load; single-threaded emit keeps
    // tarball hashes byte-for-byte reproducible across runs.
    execFileSync(tscBin, ['--singleThreaded', '-p', tempTsconfigPath], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });

    for (const spec of whitelistedFlowaySpecifiers) {
      const dtsRel = dtsSpecifiersToRelPath.get(spec)!;
      if (!existsSync(join(dtsOutDir, dtsRel))) {
        throw new Error(`Missing emitted declaration file "${dtsRel}" for whitelisted host module "${spec}".`);
      }
    }

    const runtimeExternalSet = new Set(
      PACKAGED_SDK_EXTERNAL_DEPS.filter(d => d.bundledRuntime).map(d => d.pkgName),
    );
    const [indexCode, cliCode] = await Promise.all([
      bundleStandaloneModule({
        repoRoot,
        entryPath: standaloneEntryPath,
        fileName: 'index.mjs',
        externalPackages: runtimeExternalSet,
      }),
      bundleStandaloneModule({
        repoRoot,
        entryPath: standaloneCliPath,
        fileName: 'cli.mjs',
        externalPackages: runtimeExternalSet,
        banner: '#!/usr/bin/env node\n',
      }),
    ]);

    const installedPackages = new Map<string, InstalledPackageJson>();
    const packagedDeps: Record<string, string> = {};
    for (const dep of [...PACKAGED_SDK_EXTERNAL_DEPS].sort((a, b) => compareCodeUnits(a.pkgName, b.pkgName))) {
      const info = readInstalledPackageJson(repoRoot, dep.searchBase, dep.pkgName);
      installedPackages.set(dep.pkgName, info);
      packagedDeps[dep.pkgName] = info.version;
    }

    const sdkPaths: Record<string, string[]> = {
      hono: [resolveThirdPartyTypeSubpath(installedPackages, 'hono', '.')],
      'hono/client': [resolveThirdPartyTypeSubpath(installedPackages, 'hono', './client')],
      zod: [resolveThirdPartyTypeSubpath(installedPackages, 'zod', '.')],
      react: [resolveThirdPartyTypeSubpath(installedPackages, '@types/react', '.')],
      'react/jsx-runtime': [resolveThirdPartyTypeSubpath(installedPackages, '@types/react', './jsx-runtime')],
      'react-dom': [resolveThirdPartyTypeSubpath(installedPackages, '@types/react-dom', '.')],
      'react-hook-form': [resolveThirdPartyTypeSubpath(installedPackages, 'react-hook-form', '.')],
    };

    for (const [spec, dtsRel] of [...dtsSpecifiersToRelPath.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
      if (existsSync(join(dtsOutDir, dtsRel))) {
        sdkPaths[spec] = [`./types/${dtsRel}`];
      }
    }

    const version = `0.0.0-${commit8}`;
    const packagedPkgJson = {
      name: '@floway-dev/plugin-sdk',
      version,
      type: 'module',
      description: 'Self-hosted Floway Plugin SDK (CLI, host type declarations, and ABI compatibility table)',
      engines: { node: '>=26.13' },
      bin: {
        'floway-plugin': './dist/cli.mjs',
      },
      exports: {
        '.': {
          import: './dist/index.mjs',
          types: './dist/index.d.ts',
        },
        './tsconfig.json': './tsconfig.json',
        './host-compat.json': './host-compat.json',
      },
      dependencies: packagedDeps,
    };

    const packagedTsconfig = {
      compilerOptions: {
        target: 'ESNext',
        lib: ['ESNext', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        strict: true,
        exactOptionalPropertyTypes: true,
        allowImportingTsExtensions: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
        paths: sdkPaths,
      },
    };

    const sdkDir = resolve(repoRoot, 'tools/plugin-sdk');
    const skillMdBytes = new Uint8Array(readFileSync(join(sdkDir, 'SKILL.md')));
    const readmeMdBytes = new Uint8Array(readFileSync(join(sdkDir, 'README.md')));
    const hostCompatJson = `${JSON.stringify(HOST_COMPAT_TABLE, null, 2)}\n`;
    const standaloneEntryDtsRel = toPosix(relative(repoRoot, standaloneEntryPath)).replace(/\.ts$/, '.d.ts');
    const indexDts = `export * from '../types/${standaloneEntryDtsRel}';\n`;

    const tarEntries: TarEntry[] = [
      { name: 'package/package.json', data: Buffer.from(`${JSON.stringify(packagedPkgJson, null, 2)}\n`, 'utf8') },
      { name: 'package/tsconfig.json', data: Buffer.from(`${JSON.stringify(packagedTsconfig, null, 2)}\n`, 'utf8') },
      { name: 'package/host-compat.json', data: Buffer.from(hostCompatJson, 'utf8') },
      { name: 'package/SKILL.md', data: skillMdBytes },
      { name: 'package/README.md', data: readmeMdBytes },
      { name: 'package/dist/index.mjs', data: Buffer.from(indexCode, 'utf8') },
      { name: 'package/dist/index.d.ts', data: Buffer.from(indexDts, 'utf8') },
      { name: 'package/dist/cli.mjs', data: Buffer.from(cliCode, 'utf8'), mode: 0o755 },
    ];

    collectFilesRecursive(join(sdkDir, 'templates'), 'package/templates', tarEntries);
    collectFilesRecursive(dtsOutDir, 'package/types', tarEntries);

    const tarballBytes = createDeterministicTgz(tarEntries);
    const sha256 = createHash('sha256').update(tarballBytes).digest('hex');
    const filename = `floway-plugin-sdk-${commit8}-${sha256.slice(0, 8)}.tgz`;

    const meta = parsePluginSdkMeta({
      version,
      commit,
      sha256,
      filename,
      hostContractEpoch: HOST_CONTRACT_EPOCH,
      generatedAt,
      sizeBytes: tarballBytes.byteLength,
    });

    const tarballsDir = join(outDir, 'tarballs');
    mkdirSync(tarballsDir, { recursive: true });
    for (const existing of readdirSync(tarballsDir)) {
      if (existing !== filename && isValidPluginSdkTarballFilename(existing)) {
        rmSync(join(tarballsDir, existing), { force: true });
      }
    }

    const tarballPath = join(tarballsDir, filename);
    const metaPath = join(outDir, 'meta.json');
    const skillPath = join(outDir, 'skill.md');

    writeFileSync(tarballPath, tarballBytes);
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    writeFileSync(skillPath, skillMdBytes);

    return {
      outDir,
      metaPath,
      skillPath,
      tarballPath,
      meta,
      tarballBytes,
      entryCount: tarEntries.length,
      durationMs: Math.round(performance.now() - startedAt),
    };
  } finally {
    rmSync(tempTsconfigPath, { force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  }
};
