import './register-host-compat.ts';

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSync, type Expression } from 'oxc-parser';

import {
  compilePluginSpec,
  type BuildPluginResult,
  type PluginBuildSpec,
} from '../sdk/builder.ts';
import type { HostCompatTable } from '@floway-dev/gateway-plugins-shared';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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

export const discoverBuiltinUpstreamVendors = (repoRoot: string = DEFAULT_REPO_ROOT): readonly string[] => {
  const upstreamsDir = join(resolve(repoRoot), 'upstreams');
  return readdirSync(upstreamsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name !== 'core' && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort(compareCodeUnits);
};

export interface BuildBuiltinPluginOptions {
  readonly outDir?: string;
  readonly writeArchive?: boolean;
  readonly repoRoot?: string;
  readonly hostCompatTable?: HostCompatTable;
}

const resolveBuiltinSpec = (
  vendor: string,
  options: BuildBuiltinPluginOptions,
): PluginBuildSpec => {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const discovered = discoverBuiltinUpstreamVendors(repoRoot);
  if (!discovered.includes(vendor)) {
    throw new Error(
      `Unknown built-in upstream vendor "${vendor}". `
      + `Expected one of: ${discovered.join(', ')}`,
    );
  }

  const vendorRoot = resolve(repoRoot, 'upstreams', vendor);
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
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { readonly version: string };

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
    author: 'Floway',
    description: `Built-in ${displayName} upstream`,
    contributions: {
      upstreams: [{ kind: vendor, displayName }],
    },
    outDir: resolve(options.outDir ?? resolve(repoRoot, 'dist/plugins')),
    allowedBundledFlowayPackages: new Set([
      `@floway-dev/upstream-${vendor}`,
      `@floway-dev/upstream-${vendor}-shared`,
      `@floway-dev/upstream-${vendor}-control-plane`,
      `@floway-dev/upstream-${vendor}-web`,
    ]),
    ...(options.writeArchive !== undefined ? { writeArchive: options.writeArchive } : {}),
    ...(options.hostCompatTable !== undefined ? { hostCompatTable: options.hostCompatTable } : {}),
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

export const buildBuiltinPluginArchive = async (
  vendor: string,
  options: BuildBuiltinPluginOptions = {},
): Promise<BuildPluginResult> => {
  const spec = resolveBuiltinSpec(vendor, options);
  return await compilePluginSpec(spec);
};
