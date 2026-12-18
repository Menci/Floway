import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSync } from 'oxc-parser';
import { build as viteBuild, type Plugin } from 'vite';

import { generateHostCompatTable } from './host-compat-gen.ts';
import { createDeterministicTgz, type TarEntry } from './tar.ts';
import {
  HOST_CONTRACT_EPOCH,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
  isValidPluginSdkTarballFilename,
  parsePluginSdkMeta,
  type PluginSdkMeta,
} from '@floway-dev/gateway-plugins-shared';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const DEFAULT_SDK_OUT_REL = 'web/app/dist/client/api/plugins/sdk';
const FLUENT_UTILITIES_VENDOR_DTS_REL = 'types/vendor/@fluentui/react-utilities/index.d.ts';

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const toPosix = (value: string): string => value.replaceAll('\\', '/');

const toRelativeSpec = (fromDir: string, targetFile: string): string => {
  const rel = toPosix(relative(fromDir, targetFile));
  if (isAbsolute(rel) || rel.startsWith('.')) return rel;
  return `./${rel}`;
};

interface WorkspacePackageInfo {
  readonly name: string;
  readonly dir: string;
  readonly exports: Readonly<Record<string, unknown>>;
}

// Read `packages:` directly from `pnpm-workspace.yaml` so `pack-sdk` stays
// self-contained inside `tools/plugin-sdk` (no cross-tool dependency on
// `tools/repo` or `yaml`) and tolerates pruned Docker stages where `platforms/*`
// is intentionally omitted.
const readWorkspacePatterns = (repoRoot: string): readonly string[] => {
  const raw = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '');
    if (line.trim().length === 0) continue;
    if (!inPackages) {
      if (/^packages\s*:\s*$/.test(line)) inPackages = true;
      continue;
    }
    if (!/^\s/.test(line)) break;
    const match = /^\s*-\s*(['"]?)([^'"]+)\1\s*$/.exec(line);
    if (!match) {
      throw new Error(`Unsupported packages entry in pnpm-workspace.yaml: ${rawLine}`);
    }
    const normalized = match[2]!.trim().replace(/\/+$/, '');
    if (normalized.length === 0 || normalized.startsWith('!')) {
      throw new Error(`Unsupported workspace package pattern in pnpm-workspace.yaml: ${normalized}`);
    }
    patterns.push(normalized);
  }
  if (patterns.length === 0) {
    throw new Error('pnpm-workspace.yaml declares no workspace package patterns.');
  }
  return patterns;
};

const scanWorkspacePackages = (repoRoot: string): readonly WorkspacePackageInfo[] => {
  const foundDirs = new Set<string>();
  for (const pattern of readWorkspacePatterns(repoRoot)) {
    for (const match of globSync(pattern, { cwd: repoRoot })) {
      const rel = toPosix(match).replace(/\/+$/, '');
      const abs = join(repoRoot, rel);
      if (existsSync(join(abs, 'package.json')) && statSync(abs).isDirectory()) {
        foundDirs.add(rel);
      }
    }
  }
  const results: WorkspacePackageInfo[] = [];
  for (const relDir of [...foundDirs].sort(compareCodeUnits)) {
    const dir = join(repoRoot, relDir);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      readonly name?: string;
      readonly exports?: Record<string, unknown>;
    };
    if (pkg.name?.startsWith('@floway-dev/')) {
      results.push({
        name: pkg.name,
        dir,
        exports: pkg.exports ?? {},
      });
    }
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

const THIRD_PARTY_TYPES_PACKAGE: Readonly<Record<string, string>> = {
  react: '@types/react',
  'react-dom': '@types/react-dom',
};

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

const splitThirdPartySpecifier = (specifier: string): { readonly pkgName: string; readonly subpath: string } => {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    if (parts.length < 2) {
      throw new Error(`Invalid scoped module specifier "${specifier}".`);
    }
    const pkgName = `${parts[0]!}/${parts[1]!}`;
    const rest = parts.slice(2).join('/');
    return { pkgName, subpath: rest.length > 0 ? `./${rest}` : '.' };
  }
  const slashIndex = specifier.indexOf('/');
  if (slashIndex === -1) return { pkgName: specifier, subpath: '.' };
  return {
    pkgName: specifier.slice(0, slashIndex),
    subpath: `./${specifier.slice(slashIndex + 1)}`,
  };
};

const resolveThirdPartyHostTypePath = (
  installedPackages: ReadonlyMap<string, InstalledPackageJson>,
  specifier: string,
): string => {
  const { pkgName, subpath } = splitThirdPartySpecifier(specifier);
  if (!installedPackages.has(pkgName)) {
    throw new Error(`Whitelisted third-party host package "${pkgName}" (from "${specifier}") is missing from PACKAGED_SDK_EXTERNAL_DEPS.`);
  }
  const typesPkgName = THIRD_PARTY_TYPES_PACKAGE[pkgName] ?? pkgName;
  const typesPkg = installedPackages.get(typesPkgName);
  if (typesPkg === undefined) {
    throw new Error(`Type package "${typesPkgName}" for whitelisted host specifier "${specifier}" is missing from PACKAGED_SDK_EXTERNAL_DEPS.`);
  }
  const fromExports = typesPkg.exports ? extractExportPath(typesPkg.exports[subpath]) : null;
  const rel = fromExports ?? (subpath === '.' ? (typesPkg.types ?? './index.d.ts') : null);
  if (rel === null) {
    throw new Error(`Could not determine type entry for "${typesPkgName}" subpath "${subpath}" (specifier "${specifier}").`);
  }
  return `../../${typesPkgName}/${rel.replace(/^\.\//, '')}`;
};

// Ship Floway's patched `@fluentui/react-utilities` declaration file so
// standalone plugins using `fluentComponents` typecheck cleanly under
// `exactOptionalPropertyTypes: true` without needing pnpm patches.
const readPatchedFluentUtilitiesDts = (repoRoot: string): Uint8Array => {
  const componentsDir = realpathSync(resolve(repoRoot, 'web/app/node_modules/@fluentui/react-components'));
  const req = createRequire(join(componentsDir, 'package.json'));
  const utilPkgPath = req.resolve('@fluentui/react-utilities/package.json');
  const utilDtsPath = join(dirname(utilPkgPath), 'dist/index.d.ts');
  if (!existsSync(utilDtsPath)) {
    throw new Error(`Could not locate @fluentui/react-utilities declaration file at "${utilDtsPath}".`);
  }
  const content = readFileSync(utilDtsPath, 'utf8');
  if (!content.includes('NonNullable<Props[ObscureEventName]>')) {
    throw new Error(
      `Expected patched @fluentui/react-utilities declaration at "${utilDtsPath}" for exactOptionalPropertyTypes compatibility.`,
    );
  }
  return Buffer.from(content, 'utf8');
};

const resolveGitCommit = (repoRoot: string, explicitCommit?: string): string => {
  const raw = (explicitCommit ?? process.env.FLOWAY_COMMIT ?? '').trim();
  if (raw.length > 0) return raw;
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (sha.length > 0) return sha;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not resolve git commit SHA (set FLOWAY_COMMIT or pass --commit <sha>): ${message}`,
      { cause: error },
    );
  }
  throw new Error('Could not resolve git commit SHA (set FLOWAY_COMMIT or pass --commit <sha>).');
};

const collectDtsFiles = (dir: string, out: string[]): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDtsFiles(abs, out);
    } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
      out.push(abs);
    }
  }
};

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

const isAstNode = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';

const rewriteInternalFlowayImportsInDts = (
  dtsOutDir: string,
  dtsSpecifiersToRelPath: ReadonlyMap<string, string>,
  whitelistedFlowaySpecifiers: ReadonlySet<string>,
): void => {
  const dtsFiles: string[] = [];
  collectDtsFiles(dtsOutDir, dtsFiles);

  for (const dtsFile of dtsFiles) {
    const source = readFileSync(dtsFile, 'utf8');
    if (!source.includes('@floway-dev/')) continue;

    const parsed = parseSync(dtsFile, source, { sourceType: 'module', lang: 'dts' });
    if (parsed.errors.length > 0) {
      throw new Error(`Failed to parse emitted declaration file "${dtsFile}": ${parsed.errors[0]!.message}`);
    }

    const edits: TextEdit[] = [];
    const stack: unknown[] = [parsed.program];

    while (stack.length > 0) {
      const node = stack.pop();
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
        continue;
      }
      if (!isAstNode(node)) continue;

      let literalNode: unknown = null;
      if (
        node.type === 'ImportDeclaration'
        || node.type === 'ExportNamedDeclaration'
        || node.type === 'ExportAllDeclaration'
        || node.type === 'TSImportType'
      ) {
        literalNode = node.source;
      } else if (node.type === 'TSExternalModuleReference') {
        literalNode = node.expression;
      }

      if (
        isAstNode(literalNode)
        && literalNode.type === 'Literal'
        && typeof literalNode.value === 'string'
        && typeof literalNode.start === 'number'
        && typeof literalNode.end === 'number'
      ) {
        const spec = literalNode.value;
        if (spec.startsWith('@floway-dev/') && !whitelistedFlowaySpecifiers.has(spec) && spec !== '@floway-dev/plugin-sdk') {
          const targetDtsRel = dtsSpecifiersToRelPath.get(spec);
          if (targetDtsRel === undefined) {
            throw new Error(
              `Emitted declaration file "${dtsFile}" references unmapped internal specifier "${spec}".`,
            );
          }
          const targetAbsDts = join(dtsOutDir, targetDtsRel);
          if (!existsSync(targetAbsDts)) {
            throw new Error(
              `Emitted declaration file "${dtsFile}" references "${spec}" whose declaration "${targetDtsRel}" was not emitted.`,
            );
          }
          const relSpec = toRelativeSpec(dirname(dtsFile), targetAbsDts);
          edits.push({
            start: literalNode.start,
            end: literalNode.end,
            replacement: JSON.stringify(relSpec),
          });
        }
      }

      for (const [key, child] of Object.entries(node)) {
        if (key === 'type' || key === 'start' || key === 'end') continue;
        if (child !== null && typeof child === 'object') stack.push(child);
      }
    }

    if (edits.length > 0) {
      edits.sort((a, b) => b.start - a.start);
      let rewritten = source;
      for (const edit of edits) {
        rewritten = `${rewritten.slice(0, edit.start)}${edit.replacement}${rewritten.slice(edit.end)}`;
      }
      writeFileSync(dtsFile, rewritten, 'utf8');
    }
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

const EXTERNAL_STANDALONE_INDEX_PLUGIN: Plugin = {
  name: 'floway-external-standalone-index',
  enforce: 'pre',
  resolveId(source) {
    if (source === './standalone-index.ts') {
      return { id: './index.mjs', external: true };
    }
    return null;
  },
};

const bundleStandaloneModule = async (params: {
  readonly repoRoot: string;
  readonly entryPath: string;
  readonly fileName: string;
  readonly externalPackages: ReadonlySet<string>;
  readonly plugins?: readonly Plugin[];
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
    ...(params.plugins !== undefined ? { plugins: [...params.plugins] } : {}),
    build: {
      write: false,
      target: 'node26',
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
  const commit8 = commit.slice(0, 8).toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (commit8.length === 0) {
    throw new Error(`Resolved git commit "${commit}" does not contain valid identifier characters.`);
  }
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  const workspacePackages = scanWorkspacePackages(repoRoot);
  const allHostSpecifiers = [...new Set<string>([
    ...HOST_SERVER_MODULE_SPECIFIERS,
    ...HOST_WEB_MODULE_SPECIFIERS,
  ])].sort(compareCodeUnits);
  const whitelistedFlowaySpecifiers = new Set<string>(
    allHostSpecifiers.filter(spec => spec.startsWith('@floway-dev/')),
  );
  const whitelistedThirdPartySpecifiers = allHostSpecifiers.filter(spec => !spec.startsWith('@floway-dev/'));

  const dtsSpecifiersToRelPath = new Map<string, string>();
  const specifiersToAbsTarget = new Map<string, string>();
  const entryFiles: string[] = [];

  for (const pkg of workspacePackages) {
    for (const [sub, exp] of Object.entries(pkg.exports)) {
      const rel = extractExportPath(exp);
      if (rel === null || (!rel.endsWith('.ts') && !rel.endsWith('.tsx'))) continue;
      const spec = sub === '.' ? pkg.name : `${pkg.name}/${sub.slice(2)}`;
      const absTarget = resolve(pkg.dir, rel);
      const repoRel = toPosix(relative(repoRoot, absTarget));
      specifiersToAbsTarget.set(spec, absTarget);
      dtsSpecifiersToRelPath.set(spec, repoRel.replace(/\.tsx?$/, '.d.ts'));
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

  const standaloneEntryPath = resolve(repoRoot, 'tools/plugin-sdk/src/sdk/standalone-index.ts');
  const standaloneBinPath = resolve(repoRoot, 'tools/plugin-sdk/src/sdk/standalone-bin.ts');
  entryFiles.push(standaloneEntryPath);

  const tempRoot = mkdtempSync(join(tmpdir(), 'floway-pack-sdk-'));
  const dtsOutDir = join(tempRoot, 'types');
  const tempTsconfigPath = join(tempRoot, 'tsconfig.pack-sdk.json');

  try {
    const emitPathsMap: Record<string, string[]> = {};
    for (const [spec, absTarget] of [...specifiersToAbsTarget.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
      emitPathsMap[spec] = [toRelativeSpec(tempRoot, absTarget)];
    }

    writeFileSync(
      tempTsconfigPath,
      JSON.stringify({
        extends: resolve(repoRoot, 'tsconfig.base.json'),
        compilerOptions: {
          lib: ['ESNext', 'DOM', 'DOM.Iterable'],
          jsx: 'react-jsx',
          noEmit: false,
          emitDeclarationOnly: true,
          declaration: true,
          declarationMap: false,
          skipLibCheck: true,
          rootDir: repoRoot,
          outDir: dtsOutDir,
          paths: emitPathsMap,
        },
        files: entryFiles.sort(compareCodeUnits),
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
    try {
      execFileSync(tscBin, ['--singleThreaded', '-p', tempTsconfigPath], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (error) {
      const execErr = error as { readonly stdout?: string; readonly stderr?: string; readonly message?: string };
      const details = [execErr.stdout?.trim(), execErr.stderr?.trim()].filter(Boolean).join('\n');
      throw new Error(
        details.length > 0
          ? `Failed to emit SDK declaration files:\n${details}`
          : `Failed to emit SDK declaration files: ${execErr.message ?? String(error)}`,
        { cause: error },
      );
    }

    for (const spec of whitelistedFlowaySpecifiers) {
      const dtsRel = dtsSpecifiersToRelPath.get(spec)!;
      if (!existsSync(join(dtsOutDir, dtsRel))) {
        throw new Error(`Missing emitted declaration file "${dtsRel}" for whitelisted host module "${spec}".`);
      }
    }

    rewriteInternalFlowayImportsInDts(dtsOutDir, dtsSpecifiersToRelPath, whitelistedFlowaySpecifiers);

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
        entryPath: standaloneBinPath,
        fileName: 'cli.mjs',
        externalPackages: runtimeExternalSet,
        plugins: [EXTERNAL_STANDALONE_INDEX_PLUGIN],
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

    const unsortedSdkPaths = new Map<string, string[]>();
    for (const spec of whitelistedThirdPartySpecifiers) {
      unsortedSdkPaths.set(spec, [resolveThirdPartyHostTypePath(installedPackages, spec)]);
    }
    for (const spec of whitelistedFlowaySpecifiers) {
      const dtsRel = dtsSpecifiersToRelPath.get(spec)!;
      unsortedSdkPaths.set(spec, [`./types/${dtsRel}`]);
    }
    unsortedSdkPaths.set('@floway-dev/plugin-sdk', ['./dist/index.d.ts']);
    unsortedSdkPaths.set('@fluentui/react-utilities', [`./${FLUENT_UTILITIES_VENDOR_DTS_REL}`]);

    const sdkPaths: Record<string, string[]> = {};
    for (const [key, value] of [...unsortedSdkPaths.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
      sdkPaths[key] = value;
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
    const fullCompatTable = generateHostCompatTable({ repoRoot, includeTypeOnly: true });
    const hostCompatJson = `${JSON.stringify(fullCompatTable, null, 2)}\n`;
    const standaloneEntryDtsRel = toPosix(relative(repoRoot, standaloneEntryPath)).replace(/\.ts$/, '.d.ts');
    const indexDts = `export * from '../types/${standaloneEntryDtsRel}';\n`;
    const patchedFluentUtilitiesDts = readPatchedFluentUtilitiesDts(repoRoot);

    const tarEntries: TarEntry[] = [
      { name: 'package/package.json', data: Buffer.from(`${JSON.stringify(packagedPkgJson, null, 2)}\n`, 'utf8') },
      { name: 'package/tsconfig.json', data: Buffer.from(`${JSON.stringify(packagedTsconfig, null, 2)}\n`, 'utf8') },
      { name: 'package/host-compat.json', data: Buffer.from(hostCompatJson, 'utf8') },
      { name: 'package/SKILL.md', data: skillMdBytes },
      { name: 'package/README.md', data: readmeMdBytes },
      { name: 'package/dist/index.mjs', data: Buffer.from(indexCode, 'utf8') },
      { name: 'package/dist/index.d.ts', data: Buffer.from(indexDts, 'utf8') },
      { name: 'package/dist/cli.mjs', data: Buffer.from(cliCode, 'utf8'), mode: 0o755 },
      { name: `package/${FLUENT_UTILITIES_VENDOR_DTS_REL}`, data: patchedFluentUtilitiesDts },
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
    rmSync(tempRoot, { recursive: true, force: true });
  }
};
