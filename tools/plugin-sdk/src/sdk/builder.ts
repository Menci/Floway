import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';

import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { createGenerator, presetWind3 } from 'unocss';
import { build as viteBuild, runnerImport, type Plugin } from 'vite';

import {
  describeInvalidInternalHostModule,
  parseFlowayPluginConfig,
  type ParsedFlowayPluginConfig,
} from './config.ts';
import {
  createPluginFactoryBundler,
  type PluginFactoryBundleCapture,
} from './factory-bundle-plugin.ts';
import { getDefaultHostCompatTable } from './host-compat-default.ts';
import { resolveSdkPackageRoot } from './sdk-root.ts';
import {
  collectRequiredHostContractTypes,
  DATA_PLANE_PIPELINE_ROUTE_KEYS,
  formatPluginArchiveFilename,
  HOST_SERVER_MODULE_LEVELS,
  HOST_WEB_MODULE_LEVELS,
  isInternalHostModule,
  parsePluginManifest,
  PIPELINE_STAGE_ANCHORS,
  PLUGIN_ARCHIVE_EXTENSION,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type HostCompatTable,
  type PluginContributions,
  type PluginInternalHostModules,
  type PluginLocalizedText,
  type PluginManifest,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';
import { flowayUnoConfigBase } from '@floway-dev/web-winui/unocss-config';

const EMPTY_PACKAGE_SET: ReadonlySet<string> = new Set();

// Local midnight 2020-01-01 so fflate's DOS timestamp encoder (which reads
// local getFullYear/getMonth/getDate/getHours) produces identical bytes across
// all host timezones.
const DETERMINISTIC_ZIP_MTIME = new Date(2020, 0, 1, 0, 0, 0);
const IGNORED_SCAN_DIRS = new Set(['node_modules', 'dist', '__tests__', 'locales', '.git']);

const SERVER_RESOLVE_CONDITIONS = ['workerd', 'worker', 'browser', 'module', 'import', 'default'];
const WEB_RESOLVE_CONDITIONS = ['browser', 'module', 'import', 'default'];

const PLUGIN_SDK_CONFIG_STUB_ID = '\0floway-plugin-sdk-config-stub';

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
    if (parent === dir) return resolve(resolveSdkPackageRoot(), 'tsconfig.json');
    dir = parent;
  }
};
const PLUGIN_SDK_CONFIG_STUB_PLUGIN: Plugin = {
  name: 'floway-plugin-sdk-config-stub',
  enforce: 'pre',
  resolveId(id) {
    if (id === '@floway-dev/plugin-sdk') return PLUGIN_SDK_CONFIG_STUB_ID;
    return null;
  },
  load(id) {
    if (id === PLUGIN_SDK_CONFIG_STUB_ID) {
      return [
        'export const defineFlowayPlugin = (config) => config;',
        `export const DATA_PLANE_PIPELINE_ROUTE_KEYS = ${JSON.stringify(DATA_PLANE_PIPELINE_ROUTE_KEYS)};`,
        `export const HOST_SERVER_MODULE_LEVELS = ${JSON.stringify(HOST_SERVER_MODULE_LEVELS)};`,
        `export const HOST_WEB_MODULE_LEVELS = ${JSON.stringify(HOST_WEB_MODULE_LEVELS)};`,
        `export const PIPELINE_STAGE_ANCHORS = ${JSON.stringify(PIPELINE_STAGE_ANCHORS)};`,
        '',
      ].join('\n');
    }
    return null;
  },
};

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
  return (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx')
    && !filePath.endsWith('.css.ts')
    && !filePath.endsWith('.d.ts');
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
  readonly capture: PluginFactoryBundleCapture;
}

const buildPluginSide = async (params: {
  readonly side: PluginSide;
  readonly rootDir: string;
  readonly entryId: string;
  readonly virtualEntryCode?: string;
  readonly fallbackTsconfig?: string;
  readonly allowedBundledFlowayPackages: ReadonlySet<string>;
}): Promise<BuiltSideOutput> => {
  const { plugin: factoryPlugin, capture } = createPluginFactoryBundler({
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
  plugins.push(factoryPlugin);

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
      conditions: params.side === 'web' ? WEB_RESOLVE_CONDITIONS : SERVER_RESOLVE_CONDITIONS,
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

  if (!capture.exportedNames.has('setup')) {
    const hint = capture.exportedNames.has('default')
      ? ' Found a default export; export a named `setup` function (`export const setup = ...`) instead of `export default { setup }`.'
      : ' Export a named `setup` function (`export const setup = ...`).';
    throw new Error(
      `Plugin ${params.side} entry "${params.entryId}" does not export a named "setup" function.${hint}`,
    );
  }

  return {
    code: chunks[0]!.code,
    capture,
  };
};

const buildSideHostCompat = (
  side: PluginSide,
  importedSymbols: Readonly<Record<string, ReadonlySet<string>>>,
  contributions: PluginContributions,
  hostCompatTable: HostCompatTable,
): Readonly<Record<string, Readonly<Record<string, string>>>> => {
  const requiredSymbols = new Map<string, Set<string>>();

  const addSymbols = (source: Readonly<Record<string, ReadonlySet<string>>>): void => {
    for (const [specifier, symbols] of Object.entries(source)) {
      let set = requiredSymbols.get(specifier);
      if (set === undefined) {
        set = new Set<string>();
        requiredSymbols.set(specifier, set);
      }
      for (const symbolName of symbols) {
        set.add(symbolName);
      }
    }
  };

  addSymbols(importedSymbols);
  addSymbols(collectRequiredHostContractTypes(side, contributions));

  const result: Record<string, Record<string, string>> = {};
  for (const specifier of [...requiredSymbols.keys()].sort(compareCodeUnits)) {
    if (!Object.hasOwn(hostCompatTable.packages, specifier)) {
      throw new Error(
        `Host compat table has no entry for ${side} package "${specifier}". `
        + 'Run `generate-host-compat` to refresh host-compat.generated.ts.',
      );
    }
    const hostSymbols = hostCompatTable.packages[specifier]!;
    const symbolMap: Record<string, string> = {};
    for (const symbolName of [...requiredSymbols.get(specifier)!].sort(compareCodeUnits)) {
      if (!Object.hasOwn(hostSymbols, symbolName)) {
        throw new Error(
          `Host compat table for "${specifier}" has no entry for required ${side} symbol "${symbolName}".`,
        );
      }
      symbolMap[symbolName] = hostSymbols[symbolName]!;
    }
    result[specifier] = symbolMap;
  }
  return result;
};

const validateSideInternalHostModules = (
  side: PluginSide,
  importedSymbols: Readonly<Record<string, ReadonlySet<string>>>,
  declared: readonly string[] | undefined,
): readonly string[] | undefined => {
  const declaredList = declared ?? [];
  const declaredSet = new Set<string>();
  for (const specifier of declaredList) {
    if (declaredSet.has(specifier)) {
      throw new Error(`Duplicate internalHostModules.${side} declaration: "${specifier}".`);
    }
    const invalidReason = describeInvalidInternalHostModule(side, specifier);
    if (invalidReason !== null) {
      throw new Error(invalidReason);
    }
    declaredSet.add(specifier);
  }

  const importedSpecifiers = Object.keys(importedSymbols).sort(compareCodeUnits);
  const undeclared: string[] = [];
  for (const specifier of importedSpecifiers) {
    if (isInternalHostModule(side, specifier) && !declaredSet.has(specifier)) {
      undeclared.push(specifier);
    }
  }
  if (undeclared.length > 0) {
    throw new Error(
      `Undeclared internal ${side} host module import(s): ${undeclared.join(', ')}. `
      + `Prefer standard host modules when possible; if required, declare them explicitly in internalHostModules.${side}.`,
    );
  }

  const unused = [...declaredSet].filter(specifier => !Object.hasOwn(importedSymbols, specifier)).sort(compareCodeUnits);
  if (unused.length > 0) {
    throw new Error(
      `Unused internalHostModules.${side} declaration(s): ${unused.join(', ')}. `
      + `The compiled ${side} bundle does not import them; remove unused entries from internalHostModules.${side}.`,
    );
  }

  const sorted = [...declaredSet].sort(compareCodeUnits);
  return sorted.length > 0 ? sorted : undefined;
};

const readArchiveManifestId = (archivePath: string): string | null => {
  try {
    const bytes = new Uint8Array(readFileSync(archivePath));
    const entries = unzipSync(bytes, { filter: file => file.name === 'manifest.json' });
    const manifestBytes = entries['manifest.json'];
    if (manifestBytes === undefined) return null;
    const raw: unknown = JSON.parse(strFromU8(manifestBytes));
    return isPlainObject(raw) && typeof raw.id === 'string' ? raw.id : null;
  } catch {
    return null;
  }
};

const removeStalePluginArchives = (
  outDir: string,
  pluginId: string,
  currentFilename: string,
): void => {
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(PLUGIN_ARCHIVE_EXTENSION) || entry.name === currentFilename) {
      continue;
    }
    const candidatePath = join(outDir, entry.name);
    if (readArchiveManifestId(candidatePath) === pluginId) {
      rmSync(candidatePath);
    }
  }
};

export interface PluginBuildSpec {
  readonly id: string;
  readonly name: PluginLocalizedText;
  readonly version: string;
  readonly description?: PluginLocalizedText;
  readonly author?: string;
  readonly homepage?: string;
  readonly contributions: PluginContributions;
  readonly internalHostModules?: PluginInternalHostModules;
  readonly outDir: string;
  readonly fallbackTsconfig?: string;
  readonly allowedBundledFlowayPackages: ReadonlySet<string>;
  readonly writeArchive?: boolean;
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

export interface BuildPluginOptions {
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

export const compilePluginSpec = async (spec: PluginBuildSpec): Promise<BuildPluginResult> => {
  const startedAt = performance.now();
  const hostCompatTable = await getDefaultHostCompatTable();
  const archiveEntries = new Map<string, Uint8Array>();

  let serverCompat: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  let webCompat: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  let validatedServerInternal: readonly string[] | undefined;
  let validatedWebInternal: readonly string[] | undefined;
  let webStyles: string[] | undefined;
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
    validatedServerInternal = validateSideInternalHostModules(
      'server',
      serverOut.capture.importedSymbols,
      spec.internalHostModules?.server,
    );
    serverCompat = buildSideHostCompat(
      'server',
      serverOut.capture.importedSymbols,
      spec.contributions,
      hostCompatTable,
    );
  } else if ((spec.internalHostModules?.server?.length ?? 0) > 0) {
    throw new Error('internalHostModules.server cannot be declared when no server entry is configured.');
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
    validatedWebInternal = validateSideInternalHostModules(
      'web',
      webOut.capture.importedSymbols,
      spec.internalHostModules?.web,
    );
    webCompat = buildSideHostCompat(
      'web',
      webOut.capture.importedSymbols,
      spec.contributions,
      hostCompatTable,
    );

    const styleCss = await generatePluginWebCss(
      spec.web.sourceDir,
      webOut.capture.bundledModuleIds,
      webOut.capture.emittedCss,
    );
    if (styleCss.length > 0) {
      archiveEntries.set('web/style.css', strToU8(styleCss));
      webStyles = ['web/style.css'];
    }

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
  } else if ((spec.internalHostModules?.web?.length ?? 0) > 0) {
    throw new Error('internalHostModules.web cannot be declared when no web entry is configured.');
  }

  const internalHostModules: PluginInternalHostModules | undefined =
    validatedServerInternal !== undefined || validatedWebInternal !== undefined
      ? {
          ...(validatedServerInternal !== undefined ? { server: validatedServerInternal } : {}),
          ...(validatedWebInternal !== undefined ? { web: validatedWebInternal } : {}),
        }
      : undefined;

  const webManifestEntry = spec.web !== undefined
    ? {
        entry: 'web/index.mjs',
        ...(webStyles !== undefined ? { styles: webStyles } : {}),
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
      hostContractEpoch: hostCompatTable.hostContractEpoch,
      ...(serverCompat !== undefined ? { server: serverCompat } : {}),
      ...(webCompat !== undefined ? { web: webCompat } : {}),
    },
    contributions: spec.contributions,
    ...(internalHostModules !== undefined ? { internalHostModules } : {}),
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
  const archiveFilename = formatPluginArchiveFilename(manifest.id, manifest.version);
  const archivePath = join(spec.outDir, archiveFilename);

  if (spec.writeArchive !== false) {
    mkdirSync(spec.outDir, { recursive: true });
    removeStalePluginArchives(spec.outDir, manifest.id, archiveFilename);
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

const resolveConfigSpec = async (
  configPath: string,
  options: BuildPluginOptions,
): Promise<PluginBuildSpec> => {
  const absConfigPath = resolve(configPath);
  if (!existsSync(absConfigPath)) {
    throw new Error(`Plugin config file not found: ${absConfigPath}`);
  }
  const projectRoot = dirname(absConfigPath);
  const fallbackTsconfig = resolveFallbackTsconfig(projectRoot);
  const { module } = await runnerImport<{ default?: unknown }>(absConfigPath, {
    configFile: false,
    logLevel: 'silent',
    root: projectRoot,
    ...(fallbackTsconfig !== undefined ? { tsconfig: fallbackTsconfig } : {}),
    plugins: [PLUGIN_SDK_CONFIG_STUB_PLUGIN],
  });

  const config: ParsedFlowayPluginConfig = parseFlowayPluginConfig(module.default);

  const serverSpec = config.server !== undefined
    ? {
        rootDir: projectRoot,
        entryId: resolve(projectRoot, config.server.entry),
      }
    : undefined;

  let webSpec: PluginBuildSpec['web'];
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
    ...(config.internalHostModules !== undefined ? { internalHostModules: config.internalHostModules } : {}),
    outDir: resolve(options.outDir ?? resolve(projectRoot, 'dist')),
    ...(fallbackTsconfig !== undefined ? { fallbackTsconfig } : {}),
    allowedBundledFlowayPackages: EMPTY_PACKAGE_SET,
    ...(options.writeArchive !== undefined ? { writeArchive: options.writeArchive } : {}),
    ...(serverSpec !== undefined ? { server: serverSpec } : {}),
    ...(webSpec !== undefined ? { web: webSpec } : {}),
  };
};

export const buildPluginArchive = async (
  options: BuildPluginOptions = {},
): Promise<BuildPluginResult> => {
  const spec = await resolveConfigSpec(
    options.configPath ?? resolve('floway.plugin.ts'),
    options,
  );
  return await compilePluginSpec(spec);
};
