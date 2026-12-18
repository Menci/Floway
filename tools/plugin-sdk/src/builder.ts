import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { strToU8, zipSync, type Zippable } from 'fflate';
import { parseSync, type Expression } from 'oxc-parser';
import { createGenerator, presetWind3 } from 'unocss';
import { build as viteBuild, runnerImport, type Plugin } from 'vite';

import { b2FactoryPlugin, type B2FactoryBuildCapture } from './b2-factory-plugin.ts';
import { parseFlowayPluginConfig, type FlowayPluginConfig } from './config.ts';
import {
  HOST_COMPAT_TABLE,
  parsePluginManifest,
  PLUGIN_ARCHIVE_EXTENSION,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginContributions,
  type PluginManifest,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';
import { flowayUnoConfigBase } from '@floway-dev/web-winui/unocss-config';

export const BUILTIN_UPSTREAM_VENDORS = [
  'azure',
  'chatgpt',
  'claude-code',
  'copilot',
  'custom',
  'kimi-code',
  'ollama',
  'vertex',
] as const;

export type BuiltinUpstreamVendor = (typeof BUILTIN_UPSTREAM_VENDORS)[number];

const BUILTIN_VENDOR_SET: ReadonlySet<string> = new Set(BUILTIN_UPSTREAM_VENDORS);
const EMPTY_PACKAGE_SET: ReadonlySet<string> = new Set();
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const SDK_TSCONFIG_PATH = resolve(fileURLToPath(new URL('../tsconfig.json', import.meta.url)));
const DETERMINISTIC_ZIP_MTIME = new Date('2020-01-01T00:00:00.000Z');
const IGNORED_SCAN_DIRS = new Set(['node_modules', 'dist', '__tests__', 'locales', '.git']);

// A freshly scaffolded workspace extends `@floway-dev/plugin-sdk/tsconfig.json`,
// which only resolves once the SDK is installed in that directory's node_modules.
// Walk ancestor directories directly so pnpm's inherited NODE_PATH cannot
// redirect resolution to a repo-side symlink whose relative extends target fails.
const resolveFallbackTsconfig = (projectRoot: string): string | undefined => {
  let dir = resolve(projectRoot);
  while (true) {
    if (existsSync(join(dir, 'node_modules', '@floway-dev', 'plugin-sdk', 'tsconfig.json'))) {
      return undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) return SDK_TSCONFIG_PATH;
    dir = parent;
  }
};

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isBuiltinUpstreamVendor = (value: string): value is BuiltinUpstreamVendor =>
  BUILTIN_VENDOR_SET.has(value);

interface RegistrationExport {
  readonly name: string;
  readonly init: Expression | null;
}

const unwrapExpression = (expr: Expression): Expression => {
  let current = expr;
  while (
    current.type === 'ParenthesizedExpression'
    || current.type === 'TSAsExpression'
    || current.type === 'TSSatisfiesExpression'
  ) {
    current = current.expression;
  }
  return current;
};

const readDisplayNameFromRegistrationInit = (init: Expression | null): string | null => {
  if (init === null) return null;
  let target = unwrapExpression(init);
  if (target.type === 'CallExpression' && target.arguments.length === 1) {
    const arg = target.arguments[0]!;
    if (arg.type === 'SpreadElement') return null;
    target = unwrapExpression(arg);
  }
  if (target.type !== 'ObjectExpression') return null;

  for (const prop of target.properties) {
    if (prop.type !== 'Property' || prop.computed) continue;
    const keyName = prop.key.type === 'Identifier'
      ? prop.key.name
      : prop.key.type === 'Literal' && typeof prop.key.value === 'string'
        ? prop.key.value
        : null;
    if (keyName === 'displayName' && prop.value.type === 'Literal' && typeof prop.value.value === 'string') {
      return prop.value.value;
    }
  }
  return null;
};

const extractExportWithSuffix = (filePath: string, suffix: string): RegistrationExport => {
  const source = readFileSync(filePath, 'utf8');
  const parsed = parseSync(filePath, source, { sourceType: 'module' });
  const localInits = new Map<string, Expression | null>();
  const matches: RegistrationExport[] = [];

  for (const stmt of parsed.program.body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const declarator of stmt.declarations) {
        if (declarator.id.type === 'Identifier') {
          localInits.set(declarator.id.name, declarator.init);
        }
      }
      continue;
    }
    if (stmt.type !== 'ExportNamedDeclaration') continue;
    if (stmt.declaration?.type === 'VariableDeclaration') {
      for (const declarator of stmt.declaration.declarations) {
        if (declarator.id.type === 'Identifier' && declarator.id.name.endsWith(suffix)) {
          matches.push({ name: declarator.id.name, init: declarator.init });
        }
      }
    } else if (stmt.specifiers.length > 0 && !stmt.source) {
      for (const spec of stmt.specifiers) {
        if (spec.exported.type === 'Identifier' && spec.exported.name.endsWith(suffix)) {
          const localName = spec.local.type === 'Identifier' ? spec.local.name : null;
          matches.push({
            name: spec.exported.name,
            init: localName !== null ? (localInits.get(localName) ?? null) : null,
          });
        }
      }
    }
  }

  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one export ending with "${suffix}" in ${filePath}, found ${matches.length}: ${matches.map(m => m.name).join(', ')}`,
    );
  }
  return matches[0]!;
};

const buildRegisterUpstreamVirtualEntry = (exportName: string, entryPath: string): string => [
  `import { ${exportName} as registration } from ${JSON.stringify(entryPath)};`,
  'export const setup = (ctx) => {',
  '  ctx.registerUpstream(registration);',
  '};',
  '',
].join('\n');

const virtualEntryPlugin = (virtualId: string, sourceCode: string): Plugin => {
  const resolvedVirtualId = `\0${virtualId}`;
  return {
    name: `floway-plugin-virtual-entry:${virtualId}`,
    resolveId(id) {
      if (id === virtualId || id === resolvedVirtualId) return resolvedVirtualId;
      return null;
    },
    load(id) {
      if (id === resolvedVirtualId) return sourceCode;
      return null;
    },
  };
};

// Inlines `.svg?no-inline` and plain `.svg` imports directly into the web
// plugin bundle as base64 data URIs so plugin icons never issue unauthenticated
// static asset fetches from the dashboard.
const INLINE_SVG_PLUGIN: Plugin = {
  name: 'floway-plugin-inline-svg',
  enforce: 'pre',
  async resolveId(source, importer, options) {
    const queryIndex = source.indexOf('?');
    const cleanPath = queryIndex === -1 ? source : source.slice(0, queryIndex);
    const query = queryIndex === -1 ? '' : source.slice(queryIndex + 1);
    if (!cleanPath.endsWith('.svg') || query === 'raw') return null;

    const resolved = await this.resolve(cleanPath, importer, { ...options, skipSelf: true });
    if (!resolved) return null;
    const filePath = resolved.id.split('?', 1)[0]!;
    return `${filePath}?floway-svg-data-uri`;
  },
  load(id) {
    if (!id.endsWith('?floway-svg-data-uri')) return null;
    const filePath = id.slice(0, -'?floway-svg-data-uri'.length);
    const svgBytes = readFileSync(filePath);
    const dataUri = `data:image/svg+xml;base64,${svgBytes.toString('base64')}`;
    return `export default ${JSON.stringify(dataUri)};`;
  },
};

const isWebScanSourceFile = (filePath: string): boolean => {
  const ext = extname(filePath);
  return (ext === '.ts' || ext === '.tsx') && !filePath.endsWith('.css.ts') && !filePath.endsWith('.d.ts');
};

const collectWebScanFiles = (
  webSourceDir: string,
  bundledModuleIds: readonly string[],
): string[] => {
  const files = new Set<string>();

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile() && isWebScanSourceFile(entry.name)) {
        files.add(resolve(dir, entry.name));
      }
    }
  };

  walk(webSourceDir);

  for (const rawId of bundledModuleIds) {
    if (rawId.startsWith('\0')) continue;
    const filePath = rawId.split('?', 1)[0]!;
    const normalized = filePath.replaceAll('\\', '/');
    if (normalized.includes('/node_modules/')) continue;
    if (isWebScanSourceFile(filePath) && existsSync(filePath)) {
      files.add(resolve(filePath));
    }
  }

  return [...files].sort(compareCodeUnits);
};

const generatePluginWebCss = async (
  webSourceDir: string,
  bundledModuleIds: readonly string[],
  emittedCss: string,
): Promise<string> => {
  const sourceFiles = collectWebScanFiles(webSourceDir, bundledModuleIds);
  const combinedSource = sourceFiles.map(file => readFileSync(file, 'utf8')).join('\n');

  const generator = await createGenerator({
    presets: [presetWind3()],
    ...flowayUnoConfigBase,
  });
  const { css: unoCss } = await generator.generate(combinedSource, { preflights: false });

  const parts = [unoCss.trim(), emittedCss.trim()].filter(part => part.length > 0);
  return parts.length > 0 ? `${parts.join('\n')}\n` : '';
};

const evaluateLocaleFile = async (absPath: string, fallbackTsconfig?: string): Promise<Record<string, unknown>> => {
  if (absPath.endsWith('.json')) {
    const parsed: unknown = JSON.parse(readFileSync(absPath, 'utf8'));
    if (!isPlainObject(parsed)) {
      throw new Error(`Locale JSON file "${absPath}" must export a plain object.`);
    }
    return parsed;
  }

  const { module } = await runnerImport<Record<string, unknown>>(absPath, {
    configFile: false,
    logLevel: 'silent',
    root: dirname(absPath),
    ...(fallbackTsconfig !== undefined ? { tsconfig: fallbackTsconfig } : {}),
  });

  if (isPlainObject(module.default)) {
    return module.default;
  }

  const objectExports = Object.values(module).filter(isPlainObject);
  if (objectExports.length === 1) {
    return objectExports[0]!;
  }

  throw new Error(
    `Locale module "${absPath}" must export a default object or a single named plain object (found ${objectExports.length}).`,
  );
};

interface BuiltSideOutput {
  readonly code: string;
  readonly capture: B2FactoryBuildCapture;
}

const buildPluginSide = async (params: {
  readonly side: PluginSide;
  readonly rootDir: string;
  readonly entryId: string;
  readonly virtualEntryCode?: string;
  readonly fallbackTsconfig?: string;
  readonly allowedBundledFlowayPackages: ReadonlySet<string>;
}): Promise<BuiltSideOutput> => {
  const { plugin: b2Plugin, capture } = b2FactoryPlugin({
    side: params.side,
    allowedBundledFlowayPackages: params.allowedBundledFlowayPackages,
  });

  const plugins: Plugin[] = [];
  if (params.virtualEntryCode !== undefined) {
    plugins.push(virtualEntryPlugin(params.entryId, params.virtualEntryCode));
  }
  if (params.side === 'web') {
    plugins.push(INLINE_SVG_PLUGIN);
  }
  plugins.push(b2Plugin);

  const output = await viteBuild({
    configFile: false,
    logLevel: 'silent',
    mode: 'production',
    root: params.rootDir,
    ...(params.fallbackTsconfig !== undefined ? { tsconfig: params.fallbackTsconfig } : {}),
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    resolve: {
      conditions: ['worker', 'browser', 'module', 'import', 'default'],
      mainFields: ['browser', 'module', 'main'],
    },
    oxc: {
      jsx: {
        runtime: 'automatic',
        development: false,
      },
    },
    plugins,
    build: {
      write: false,
      target: 'es2022',
      minify: false,
      sourcemap: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      rolldownOptions: {
        input: params.entryId,
        preserveEntrySignatures: 'strict',
        output: {
          format: 'es',
          entryFileNames: `${params.side}/index.mjs`,
          codeSplitting: false,
        },
      },
    },
  });

  const rollupOutputs = Array.isArray(output) ? output : [output];
  const chunks = rollupOutputs.flatMap(item =>
    'output' in item ? item.output.filter(entry => entry.type === 'chunk') : []);
  if (chunks.length !== 1) {
    throw new Error(`Expected 1 chunk from ${params.side} plugin build, got ${chunks.length}.`);
  }

  return {
    code: chunks[0]!.code,
    capture,
  };
};

const buildSideHostCompat = (
  side: PluginSide,
  importedSymbols: Readonly<Record<string, ReadonlySet<string>>>,
): Readonly<Record<string, Readonly<Record<string, string>>>> => {
  const result: Record<string, Record<string, string>> = {};
  for (const specifier of Object.keys(importedSymbols).sort(compareCodeUnits)) {
    if (!Object.hasOwn(HOST_COMPAT_TABLE.packages, specifier)) {
      throw new Error(
        `Host compat table has no entry for ${side} package "${specifier}". `
        + 'Run `generate-host-compat` to refresh host-compat.generated.ts.',
      );
    }
    const hostSymbols = HOST_COMPAT_TABLE.packages[specifier]!;
    const symbolMap: Record<string, string> = {};
    for (const symbolName of [...importedSymbols[specifier]!].sort(compareCodeUnits)) {
      if (!Object.hasOwn(hostSymbols, symbolName)) {
        throw new Error(
          `Host compat table for "${specifier}" has no entry for imported ${side} symbol "${symbolName}".`,
        );
      }
      symbolMap[symbolName] = hostSymbols[symbolName]!;
    }
    result[specifier] = symbolMap;
  }
  return result;
};

interface ResolvedBuildSpec {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly contributions: PluginContributions;
  readonly outDir: string;
  readonly fallbackTsconfig?: string;
  readonly allowedBundledFlowayPackages: ReadonlySet<string>;
  readonly server?: {
    readonly rootDir: string;
    readonly entryId: string;
    readonly virtualEntryCode?: string;
  };
  readonly web?: {
    readonly rootDir: string;
    readonly sourceDir: string;
    readonly entryId: string;
    readonly virtualEntryCode?: string;
    readonly locales: Readonly<Record<string, string>>;
  };
}

const resolveBuiltinSpec = (
  vendor: BuiltinUpstreamVendor,
  outDirOverride?: string,
): ResolvedBuildSpec => {
  const vendorRoot = resolve(REPO_ROOT, 'upstreams', vendor);
  const controlPlaneDir = resolve(vendorRoot, 'control-plane');
  const controlPlaneEntry = resolve(controlPlaneDir, 'src/index.ts');
  const webDir = resolve(vendorRoot, 'web');
  const webSourceDir = resolve(webDir, 'src');
  const webEntry = resolve(webSourceDir, 'index.ts');
  const localesDir = resolve(webSourceDir, 'locales');

  const controlPlaneExport = extractExportWithSuffix(controlPlaneEntry, 'ControlPlaneRegistration').name;
  const webRegistration = extractExportWithSuffix(webEntry, 'WebRegistration');
  const displayName = readDisplayNameFromRegistrationInit(webRegistration.init);
  if (displayName === null) {
    throw new Error(`Could not locate string literal "displayName" in ${webEntry} (${webRegistration.name})`);
  }

  const pkgJsonPath = resolve(controlPlaneDir, 'package.json');
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { version: string };

  const locales: Record<string, string> = {};
  const localeFiles = readdirSync(localesDir)
    .filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .sort(compareCodeUnits);
  for (const fileName of localeFiles) {
    const lang = fileName.slice(0, -'.ts'.length);
    locales[lang] = resolve(localesDir, fileName);
  }

  return {
    id: `floway.builtin.${vendor}`,
    name: `Floway ${displayName} Upstream`,
    version: pkgJson.version,
    description: `Built-in ${displayName} upstream packaged as a Floway plugin.`,
    contributions: {
      upstreams: [{ kind: vendor, displayName }],
    },
    outDir: resolve(outDirOverride ?? resolve(REPO_ROOT, 'dist/plugins')),
    allowedBundledFlowayPackages: new Set([
      `@floway-dev/upstream-${vendor}`,
      `@floway-dev/upstream-${vendor}-shared`,
      `@floway-dev/upstream-${vendor}-control-plane`,
      `@floway-dev/upstream-${vendor}-web`,
    ]),
    server: {
      rootDir: controlPlaneDir,
      entryId: `virtual:floway-builtin-${vendor}-server.ts`,
      virtualEntryCode: buildRegisterUpstreamVirtualEntry(controlPlaneExport, controlPlaneEntry),
    },
    web: {
      rootDir: webDir,
      sourceDir: webSourceDir,
      entryId: `virtual:floway-builtin-${vendor}-web.ts`,
      virtualEntryCode: buildRegisterUpstreamVirtualEntry(webRegistration.name, webEntry),
      locales,
    },
  };
};

const resolveSdkEntryPath = (): string => {
  const tsEntry = resolve(fileURLToPath(new URL('./index.ts', import.meta.url)));
  if (existsSync(tsEntry)) return tsEntry;
  return resolve(fileURLToPath(new URL('./index.mjs', import.meta.url)));
};

const resolveConfigSpec = async (
  configPath: string,
  outDirOverride?: string,
): Promise<ResolvedBuildSpec> => {
  const absConfigPath = resolve(configPath);
  if (!existsSync(absConfigPath)) {
    throw new Error(`Plugin config file not found: ${absConfigPath}`);
  }
  const projectRoot = dirname(absConfigPath);
  const sdkEntryPath = resolveSdkEntryPath();
  const fallbackTsconfig = resolveFallbackTsconfig(projectRoot);
  const { module } = await runnerImport<{ default?: unknown }>(absConfigPath, {
    configFile: false,
    logLevel: 'silent',
    root: projectRoot,
    ...(fallbackTsconfig !== undefined ? { tsconfig: fallbackTsconfig } : {}),
    resolve: {
      alias: {
        '@floway-dev/plugin-sdk': sdkEntryPath,
      },
    },
  });

  const config: FlowayPluginConfig = parseFlowayPluginConfig(module.default);

  const serverSpec = config.server !== undefined
    ? {
        rootDir: projectRoot,
        entryId: resolve(projectRoot, config.server.entry),
      }
    : undefined;

  let webSpec: ResolvedBuildSpec['web'];
  if (config.web !== undefined) {
    const locales: Record<string, string> = {};
    for (const [lang, relPath] of Object.entries(config.web.locales ?? {}).sort(([a], [b]) => compareCodeUnits(a, b))) {
      locales[lang] = resolve(projectRoot, relPath);
    }
    const webEntry = resolve(projectRoot, config.web.entry);
    webSpec = {
      rootDir: projectRoot,
      sourceDir: dirname(webEntry),
      entryId: webEntry,
      locales,
    };
  }

  return {
    id: config.id,
    name: config.name,
    version: config.version,
    ...(config.description !== undefined ? { description: config.description } : {}),
    ...(config.author !== undefined ? { author: config.author } : {}),
    ...(config.homepage !== undefined ? { homepage: config.homepage } : {}),
    contributions: config.contributions,
    outDir: resolve(outDirOverride ?? resolve(projectRoot, 'dist')),
    ...(fallbackTsconfig !== undefined ? { fallbackTsconfig } : {}),
    allowedBundledFlowayPackages: EMPTY_PACKAGE_SET,
    ...(serverSpec !== undefined ? { server: serverSpec } : {}),
    ...(webSpec !== undefined ? { web: webSpec } : {}),
  };
};

export interface BuildPluginOptions {
  readonly builtin?: string;
  readonly configPath?: string;
  readonly outDir?: string;
  readonly writeArchive?: boolean;
}

export interface BuildPluginResult {
  readonly archivePath: string;
  readonly archiveBytes: Uint8Array;
  readonly manifest: PluginManifest;
  readonly files: readonly string[];
  readonly durationMs: number;
}

export const buildPluginArchive = async (
  options: BuildPluginOptions = {},
): Promise<BuildPluginResult> => {
  const startedAt = performance.now();

  let spec: ResolvedBuildSpec;
  if (options.builtin !== undefined) {
    if (!isBuiltinUpstreamVendor(options.builtin)) {
      throw new Error(
        `Unknown built-in upstream vendor "${options.builtin}". `
        + `Expected one of: ${BUILTIN_UPSTREAM_VENDORS.join(', ')}`,
      );
    }
    spec = resolveBuiltinSpec(options.builtin, options.outDir);
  } else {
    spec = await resolveConfigSpec(
      options.configPath ?? resolve('floway.plugin.ts'),
      options.outDir,
    );
  }

  const archiveEntries = new Map<string, Uint8Array>();

  let serverCompat: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  let webCompat: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  let webLocalesManifest: Record<string, string> | undefined;

  if (spec.server) {
    const serverOut = await buildPluginSide({
      side: 'server',
      rootDir: spec.server.rootDir,
      entryId: spec.server.entryId,
      ...(spec.server.virtualEntryCode !== undefined ? { virtualEntryCode: spec.server.virtualEntryCode } : {}),
      ...(spec.fallbackTsconfig !== undefined ? { fallbackTsconfig: spec.fallbackTsconfig } : {}),
      allowedBundledFlowayPackages: spec.allowedBundledFlowayPackages,
    });
    archiveEntries.set('server/index.mjs', strToU8(serverOut.code));
    serverCompat = buildSideHostCompat('server', serverOut.capture.importedSymbols);
  }

  if (spec.web) {
    const webOut = await buildPluginSide({
      side: 'web',
      rootDir: spec.web.rootDir,
      entryId: spec.web.entryId,
      ...(spec.web.virtualEntryCode !== undefined ? { virtualEntryCode: spec.web.virtualEntryCode } : {}),
      ...(spec.fallbackTsconfig !== undefined ? { fallbackTsconfig: spec.fallbackTsconfig } : {}),
      allowedBundledFlowayPackages: spec.allowedBundledFlowayPackages,
    });
    archiveEntries.set('web/index.mjs', strToU8(webOut.code));
    webCompat = buildSideHostCompat('web', webOut.capture.importedSymbols);

    const styleCss = await generatePluginWebCss(
      spec.web.sourceDir,
      webOut.capture.bundledModuleIds,
      webOut.capture.emittedCss,
    );
    archiveEntries.set('web/style.css', strToU8(styleCss));

    const localeEntries = Object.entries(spec.web.locales).sort(([a], [b]) => compareCodeUnits(a, b));
    if (localeEntries.length > 0) {
      webLocalesManifest = {};
      for (const [lang, localeFilePath] of localeEntries) {
        const localeObj = await evaluateLocaleFile(localeFilePath, spec.fallbackTsconfig);
        const archivePath = `web/locales/${lang}.json`;
        archiveEntries.set(archivePath, strToU8(`${JSON.stringify(localeObj, null, 2)}\n`));
        webLocalesManifest[lang] = archivePath;
      }
    }
  }

  const webManifestEntry = spec.web !== undefined
    ? {
        entry: 'web/index.mjs',
        styles: ['web/style.css'],
        ...(webLocalesManifest !== undefined ? { locales: webLocalesManifest } : {}),
      }
    : undefined;

  const manifest = parsePluginManifest({
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id: spec.id,
    name: spec.name,
    version: spec.version,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.author !== undefined ? { author: spec.author } : {}),
    ...(spec.homepage !== undefined ? { homepage: spec.homepage } : {}),
    hostCompat: {
      hostContractEpoch: HOST_COMPAT_TABLE.hostContractEpoch,
      ...(serverCompat !== undefined ? { server: serverCompat } : {}),
      ...(webCompat !== undefined ? { web: webCompat } : {}),
    },
    contributions: spec.contributions,
    ...(spec.server !== undefined ? { server: { entry: 'server/index.mjs' } } : {}),
    ...(webManifestEntry !== undefined ? { web: webManifestEntry } : {}),
  });

  archiveEntries.set('manifest.json', strToU8(`${JSON.stringify(manifest, null, 2)}\n`));

  const sortedPaths = [...archiveEntries.keys()].sort(compareCodeUnits);
  const zipInput: Zippable = {};
  for (const entryPath of sortedPaths) {
    zipInput[entryPath] = [archiveEntries.get(entryPath)!, { level: 6, mtime: DETERMINISTIC_ZIP_MTIME }];
  }

  const archiveBytes = zipSync(zipInput);
  const archivePath = join(spec.outDir, `${manifest.id}-${manifest.version}${PLUGIN_ARCHIVE_EXTENSION}`);

  if (options.writeArchive !== false) {
    mkdirSync(spec.outDir, { recursive: true });
    writeFileSync(archivePath, archiveBytes);
  }

  return {
    archivePath,
    archiveBytes,
    manifest,
    files: sortedPaths,
    durationMs: Math.round(performance.now() - startedAt),
  };
};
