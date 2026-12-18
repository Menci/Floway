// Core Floway plugin architecture invariant:
// Plugins ALWAYS adapt to the host; the host may freely break plugin
// compatibility at any time without backwards-compatibility shims.
//
// This generator hashes every exported symbol's normalized TypeScript signature
// across all whitelisted server and web host modules so compiled `.flwplg`
// manifests record exact per-symbol ABI fingerprints.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FileSystem } from 'typescript/unstable/fs';
import {
  API,
  NodeBuilderFlags,
  SymbolFlags,
  type Checker,
  type Symbol as TsSymbol,
} from 'typescript/unstable/sync';

import {
  HOST_CONTRACT_EPOCH,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
  type HostCompatTable,
} from '@floway-dev/gateway-plugins-shared';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const DEFAULT_OUTPUT_REL_PATH = 'gateway/plugins/shared/src/host-compat.generated.ts';

const VALUE_TYPE_FLAGS =
  NodeBuilderFlags.NoTruncation
  | NodeBuilderFlags.UseFullyQualifiedType
  | NodeBuilderFlags.WriteTypeArgumentsOfSignature;

const TYPE_ALIAS_FLAGS = VALUE_TYPE_FLAGS | NodeBuilderFlags.InTypeAlias;

const DECLARATION_KIND_FLAGS: readonly (readonly [string, SymbolFlags])[] = [
  ['BlockScopedVariable', SymbolFlags.BlockScopedVariable],
  ['Class', SymbolFlags.Class],
  ['ConstEnum', SymbolFlags.ConstEnum],
  ['Constructor', SymbolFlags.Constructor],
  ['EnumMember', SymbolFlags.EnumMember],
  ['Function', SymbolFlags.Function],
  ['FunctionScopedVariable', SymbolFlags.FunctionScopedVariable],
  ['GetAccessor', SymbolFlags.GetAccessor],
  ['Interface', SymbolFlags.Interface],
  ['Method', SymbolFlags.Method],
  ['NamespaceModule', SymbolFlags.NamespaceModule],
  ['Property', SymbolFlags.Property],
  ['RegularEnum', SymbolFlags.RegularEnum],
  ['SetAccessor', SymbolFlags.SetAccessor],
  ['TypeAlias', SymbolFlags.TypeAlias],
  ['ValueModule', SymbolFlags.ValueModule],
];

const VALID_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const IMPORT_TYPE_PATH_PATTERN = /import\("([^"]+)"\)/g;
const NODE_MODULES_PNPM_SEGMENT = /.*\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?/;

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const shortSha256 = (input: string): string =>
  createHash('sha256').update(input).digest('hex').slice(0, 10);

const toPosixPath = (value: string): string => value.replaceAll('\\', '/');

interface PathNormalizer {
  readonly repoRoots: readonly string[];
}

const createPathNormalizer = (repoRoot: string): PathNormalizer => {
  const candidates = new Set<string>([toPosixPath(resolve(repoRoot)).replace(/\/+$/, '')]);
  if (existsSync(repoRoot)) {
    candidates.add(toPosixPath(realpathSync(repoRoot)).replace(/\/+$/, ''));
  }
  // Longest prefix first so worktree paths strip cleanly before any ancestor match.
  const repoRoots = [...candidates].sort((a, b) => b.length - a.length || compareCodeUnits(a, b));
  return { repoRoots };
};

const normalizeImportPath = (rawPath: string, normalizer: PathNormalizer): string => {
  let normalized = toPosixPath(rawPath);

  if (NODE_MODULES_PNPM_SEGMENT.test(normalized)) {
    normalized = normalized.replace(NODE_MODULES_PNPM_SEGMENT, 'node_modules/');
  } else {
    for (const root of normalizer.repoRoots) {
      if (normalized === root) {
        normalized = '<repo>';
        break;
      }
      if (normalized.startsWith(`${root}/`)) {
        normalized = `<repo>/${normalized.slice(root.length + 1)}`;
        break;
      }
    }
  }

  return normalized;
};

export const normalizeTypeSignature = (rawType: string, repoRoot: string = DEFAULT_REPO_ROOT): string => {
  const normalizer = createPathNormalizer(repoRoot);
  return normalizeTypeWithNormalizer(rawType, normalizer);
};

const normalizeTypeWithNormalizer = (rawType: string, normalizer: PathNormalizer): string =>
  rawType
    .replace(IMPORT_TYPE_PATH_PATTERN, (_match, importPath: string) =>
      `import("${normalizeImportPath(importPath, normalizer)}")`)
    .replace(/\s+/g, ' ')
    .trim();

const declarationKindSummary = (flags: SymbolFlags): string => {
  const names: string[] = [];
  for (const [label, mask] of DECLARATION_KIND_FLAGS) {
    if ((flags & mask) !== 0) names.push(label);
  }
  return names.length > 0 ? names.join('+') : 'Unknown';
};

const hashSymbolSignature = (
  checker: Checker,
  exportSymbol: TsSymbol,
  normalizer: PathNormalizer,
): string => {
  const aliased = (exportSymbol.flags & SymbolFlags.Alias) !== 0
    ? checker.getAliasedSymbol(exportSymbol)
    : exportSymbol;
  const effective = checker.isUnknownSymbol(aliased) ? exportSymbol : aliased;

  const parts: string[] = [`kind=${declarationKindSummary(effective.flags)}`];

  if ((effective.flags & SymbolFlags.Value) !== 0) {
    const valueType = checker.getTypeOfSymbol(exportSymbol);
    if (valueType) {
      const valueStr = checker.typeToString(valueType, undefined, VALUE_TYPE_FLAGS);
      parts.push(`value=${normalizeTypeWithNormalizer(valueStr, normalizer)}`);
    }
  }

  if ((effective.flags & SymbolFlags.Type) !== 0) {
    const declaredType = checker.getDeclaredTypeOfSymbol(effective);
    const declaredStr = checker.typeToString(declaredType, undefined, TYPE_ALIAS_FLAGS);
    parts.push(`type=${normalizeTypeWithNormalizer(declaredStr, normalizer)}`);

    if ((effective.flags & (SymbolFlags.Interface | SymbolFlags.Class)) !== 0) {
      const props = [...checker.getPropertiesOfType(declaredType)]
        .sort((a, b) => compareCodeUnits(a.name, b.name));
      if (props.length > 0) {
        const memberEntries: string[] = [];
        for (const prop of props) {
          const propType = checker.getTypeOfSymbol(prop);
          const propTypeStr = propType
            ? normalizeTypeWithNormalizer(checker.typeToString(propType, undefined, VALUE_TYPE_FLAGS), normalizer)
            : 'unknown';
          const optionalMarker = (prop.flags & SymbolFlags.Optional) !== 0 ? '?' : '';
          memberEntries.push(`${prop.name}${optionalMarker}:${propTypeStr}`);
        }
        parts.push(`members={${memberEntries.join(';')}}`);
      }
    }
  }

  return shortSha256(parts.join('|'));
};

interface SideProbeSpec {
  readonly label: string;
  readonly baseDir: string;
  readonly specifiers: readonly string[];
}

const buildNamespaceProbeSource = (specifiers: readonly string[]): string => {
  const imports = specifiers.map((specifier, idx) =>
    `import * as __ns_${idx} from ${JSON.stringify(specifier)};`);
  const exportsList = specifiers.map((_, idx) => `__ns_${idx}`).join(', ');
  return `${imports.join('\n')}\nexport { ${exportsList} };\n`;
};

const buildDefaultProbeSource = (specifiers: readonly string[]): string => {
  const imports = specifiers.map((specifier, idx) =>
    `import __def_${idx} from ${JSON.stringify(specifier)};`);
  const exportsList = specifiers.map((_, idx) => `__def_${idx}`).join(', ');
  return `${imports.join('\n')}\nexport { ${exportsList} };\n`;
};

const extractStatementDefaultStatus = (
  checker: Checker,
  sourceFile: { readonly statements: readonly unknown[] },
  diagnosticPositions: ReadonlySet<number>,
  index: number,
): boolean => {
  const stmt = sourceFile.statements[index] as {
    readonly pos?: number;
    readonly end?: number;
    readonly importClause?: { readonly name?: unknown };
  } | undefined;
  const defIdent = stmt?.importClause?.name;
  if (!stmt || !defIdent) return false;
  for (const pos of diagnosticPositions) {
    if (stmt.pos !== undefined && stmt.end !== undefined && pos >= stmt.pos && pos <= stmt.end) {
      return false;
    }
  }
  const type = checker.getTypeAtLocation(defIdent as never);
  return type !== undefined && !type.isErrorType();
};

export interface GenerateHostCompatOptions {
  readonly repoRoot?: string;
}

export const generateHostCompatTable = (
  options: GenerateHostCompatOptions = {},
): HostCompatTable => {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const normalizer = createPathNormalizer(repoRoot);

  const serverSpecifierSet = new Set<string>(HOST_SERVER_MODULE_SPECIFIERS);
  const webOnlySpecifiers = HOST_WEB_MODULE_SPECIFIERS.filter(spec => !serverSpecifierSet.has(spec));

  const probes: readonly SideProbeSpec[] = [
    {
      label: 'server',
      baseDir: resolve(repoRoot, 'gateway/plugins/runtime'),
      specifiers: HOST_SERVER_MODULE_SPECIFIERS,
    },
    {
      label: 'web',
      baseDir: resolve(repoRoot, 'web/app'),
      specifiers: webOnlySpecifiers,
    },
  ];

  const virtualFiles: Record<string, string> = {};
  const projectConfigs: Array<{
    readonly probe: SideProbeSpec;
    readonly tsconfigPath: string;
    readonly nsProbePath: string;
    readonly defProbePath: string;
  }> = [];

  for (const probe of probes) {
    if (probe.specifiers.length === 0) continue;
    const nsProbeName = `__floway_compat_${probe.label}_ns__.ts`;
    const defProbeName = `__floway_compat_${probe.label}_def__.ts`;
    const tsconfigName = `__floway_compat_${probe.label}__.tsconfig.json`;
    const nsProbePath = resolve(probe.baseDir, nsProbeName);
    const defProbePath = resolve(probe.baseDir, defProbeName);
    const tsconfigPath = resolve(probe.baseDir, tsconfigName);

    virtualFiles[nsProbePath] = buildNamespaceProbeSource(probe.specifiers);
    virtualFiles[defProbePath] = buildDefaultProbeSource(probe.specifiers);
    virtualFiles[tsconfigPath] = JSON.stringify({
      extends: './tsconfig.json',
      files: [nsProbeName, defProbeName],
      include: [],
    });

    projectConfigs.push({ probe, tsconfigPath, nsProbePath, defProbePath });
  }

  const overlayFs: FileSystem = {
    fileExists: fileName => (Object.hasOwn(virtualFiles, fileName) ? true : undefined),
    readFile: fileName => (Object.hasOwn(virtualFiles, fileName) ? virtualFiles[fileName] : undefined),
  };

  const unsortedPackages = new Map<string, Readonly<Record<string, string>>>();
  const api = new API({ cwd: repoRoot, fs: overlayFs });

  try {
    const snapshot = api.updateSnapshot({
      openProjects: projectConfigs.map(cfg => cfg.tsconfigPath),
    });

    try {
      for (const { probe, tsconfigPath, nsProbePath, defProbePath } of projectConfigs) {
        const project = snapshot.getProject(tsconfigPath);
        if (!project) {
          throw new Error(`Failed to open TypeScript project for ${probe.label} host compat probe (${tsconfigPath})`);
        }

        const nsFile = project.program.getSourceFile(nsProbePath);
        const defFile = project.program.getSourceFile(defProbePath);
        if (!nsFile || !defFile) {
          throw new Error(`Failed to load virtual probe source files for ${probe.label}`);
        }

        const nsDiagnostics = project.program.getSemanticDiagnostics(nsProbePath);
        if (nsDiagnostics.length > 0) {
          const messages = nsDiagnostics.map(d => d.text).join('\n  - ');
          throw new Error(`Host compat probe (${probe.label}) failed to resolve whitelisted modules:\n  - ${messages}`);
        }

        const defDiagPositions = new Set<number>();
        for (const diag of project.program.getSemanticDiagnostics(defProbePath)) {
          defDiagPositions.add(diag.pos);
        }

        const checker = project.checker;
        const nsStatements = nsFile.statements as readonly unknown[];

        for (let i = 0; i < probe.specifiers.length; i++) {
          const specifier = probe.specifiers[i]!;
          const stmt = nsStatements[i] as {
            readonly importClause?: {
              readonly namedBindings?: { readonly name?: unknown };
            };
          } | undefined;
          const nsIdent = stmt?.importClause?.namedBindings?.name;
          if (!nsIdent) {
            throw new Error(`Unexpected AST structure for namespace import of "${specifier}"`);
          }

          const aliasSym = checker.getSymbolAtLocation(nsIdent as never);
          if (!aliasSym) {
            throw new Error(`Could not resolve symbol for whitelisted host specifier "${specifier}"`);
          }
          const moduleSym = checker.getAliasedSymbol(aliasSym);
          if (checker.isUnknownSymbol(moduleSym)) {
            throw new Error(`Resolved unknown module symbol for whitelisted host specifier "${specifier}"`);
          }

          const exportedSymbols = checker.getExportsOfModule(moduleSym);
          const symbolHashes = new Map<string, string>();

          for (const exp of exportedSymbols) {
            if (exp.name === 'export=') continue;
            symbolHashes.set(exp.name, hashSymbolSignature(checker, exp, normalizer));
          }

          const sortedBaseEntries = [...symbolHashes.entries()].sort(([a], [b]) => compareCodeUnits(a, b));
          const namespaceHash = shortSha256(
            sortedBaseEntries.map(([name, hash]) => `${name}=${hash}`).join('\n'),
          );
          symbolHashes.set('*', namespaceHash);

          if (!symbolHashes.has('default')) {
            const supportsDefault = extractStatementDefaultStatus(checker, defFile, defDiagPositions, i);
            if (supportsDefault) {
              symbolHashes.set('default', shortSha256(`synthetic-default|${namespaceHash}`));
            }
          }

          const sortedRecord: Record<string, string> = {};
          for (const [name, hash] of [...symbolHashes.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
            sortedRecord[name] = hash;
          }
          unsortedPackages.set(specifier, sortedRecord);
        }
      }
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }

  const packages: Record<string, Readonly<Record<string, string>>> = {};
  for (const specifier of [...unsortedPackages.keys()].sort(compareCodeUnits)) {
    packages[specifier] = unsortedPackages.get(specifier)!;
  }

  return {
    hostContractEpoch: HOST_CONTRACT_EPOCH,
    packages,
  };
};

const formatObjectKey = (key: string): string =>
  VALID_IDENTIFIER_PATTERN.test(key) ? key : `'${key.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

export const formatHostCompatModule = (table: HostCompatTable): string => {
  const lines: string[] = [
    '// Generated by @floway-dev/plugin-sdk. Do not edit by hand.',
    '// Plugins ALWAYS adapt to the host; the host may freely break plugin',
    '// compatibility at any time without backwards-compatibility shims.',
    "import type { HostCompatTable } from './compat.ts';",
    "import { HOST_CONTRACT_EPOCH } from './manifest.ts';",
    '',
    'export const HOST_COMPAT_TABLE: HostCompatTable = {',
    '  hostContractEpoch: HOST_CONTRACT_EPOCH,',
    '  packages: {',
  ];

  for (const specifier of Object.keys(table.packages).sort(compareCodeUnits)) {
    const symbols = table.packages[specifier]!;
    lines.push(`    ${formatObjectKey(specifier)}: {`);
    for (const symbolName of Object.keys(symbols).sort(compareCodeUnits)) {
      lines.push(`      ${formatObjectKey(symbolName)}: '${symbols[symbolName]!}',`);
    }
    lines.push('    },');
  }

  lines.push('  },');
  lines.push('};');
  lines.push('');

  return lines.join('\n');
};

const summarizeDrift = (expected: string, actual: string): string => {
  const expectedLines = expected.split('\n');
  const actualLines = actual.split('\n');
  const maxLen = Math.max(expectedLines.length, actualLines.length);
  const diffLines: string[] = [];

  for (let i = 0; i < maxLen; i++) {
    const exp = expectedLines[i];
    const act = actualLines[i];
    if (exp === act) continue;
    diffLines.push(`line ${i + 1}:`);
    if (act !== undefined) diffLines.push(`  - actual:   ${act}`);
    if (exp !== undefined) diffLines.push(`  + expected: ${exp}`);
    if (diffLines.length >= 45) {
      diffLines.push('  ... (truncated; run `generate-host-compat` to update)');
      break;
    }
  }

  return diffLines.join('\n');
};

export interface SyncHostCompatOptions {
  readonly repoRoot?: string;
  readonly outputPath?: string;
  readonly check?: boolean;
}

export interface SyncHostCompatResult {
  readonly outputPath: string;
  readonly table: HostCompatTable;
  readonly upToDate: boolean;
  readonly wrote: boolean;
  readonly diffSummary: string;
  readonly packageCount: number;
  readonly symbolCount: number;
}

export const syncHostCompatFile = (
  options: SyncHostCompatOptions = {},
): SyncHostCompatResult => {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const outputPath = resolve(repoRoot, options.outputPath ?? DEFAULT_OUTPUT_REL_PATH);
  const table = generateHostCompatTable({ repoRoot });
  const expectedContent = formatHostCompatModule(table);
  const existingContent = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '';
  const upToDate = existingContent === expectedContent;

  const packageCount = Object.keys(table.packages).length;
  const symbolCount = Object.values(table.packages).reduce(
    (sum, symbols) => sum + Object.keys(symbols).length,
    0,
  );

  if (options.check) {
    return {
      outputPath,
      table,
      upToDate,
      wrote: false,
      diffSummary: upToDate ? '' : summarizeDrift(expectedContent, existingContent),
      packageCount,
      symbolCount,
    };
  }

  if (!upToDate) {
    writeFileSync(outputPath, expectedContent, 'utf8');
  }

  return {
    outputPath,
    table,
    upToDate: true,
    wrote: !upToDate,
    diffSummary: '',
    packageCount,
    symbolCount,
  };
};
