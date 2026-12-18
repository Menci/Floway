import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SourceFile } from 'typescript/unstable/ast';
import { isImportDeclaration, isNamespaceImport } from 'typescript/unstable/ast/is';
import type { FileSystem } from 'typescript/unstable/fs';
import {
  API,
  NodeBuilderFlags,
  SignatureKind,
  SymbolFlags,
  TypePredicateKind,
  type Checker,
  type IndexInfo,
  type Signature,
  type Symbol as TsSymbol,
  type Type,
  type TypePredicate,
} from 'typescript/unstable/sync';

import {
  HOST_CONTRACT_EPOCH,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
  type HostCompatTable,
} from '@floway-dev/gateway-plugins-shared';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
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
// TypeScript encodes `unique symbol` property keys as `__@<name>@<symbolId>`,
// where `<symbolId>` is a program-wide counter that shifts whenever unrelated
// files change. Strip the ephemeral numeric ID so hashes stay deterministic.
const TS_UNIQUE_SYMBOL_KEY_PATTERN = /__@([^@\s:;,\])}>]+)@\d+/g;

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const shortSha256 = (input: string): string =>
  createHash('sha256').update(input).digest('hex').slice(0, 10);

const toPosixPath = (value: string): string => value.replaceAll('\\', '/');

const createRepoRootPrefixes = (repoRoot: string): readonly string[] => {
  const candidates = new Set<string>([toPosixPath(resolve(repoRoot)).replace(/\/+$/, '')]);
  if (existsSync(repoRoot)) {
    candidates.add(toPosixPath(realpathSync(repoRoot)).replace(/\/+$/, ''));
  }
  // Longest prefix first so a longer symlink or realpath root matches before any shorter prefix.
  return [...candidates].sort((a, b) => b.length - a.length || compareCodeUnits(a, b));
};

const normalizeImportPath = (rawPath: string, repoRoots: readonly string[]): string => {
  let normalized = toPosixPath(rawPath);

  if (NODE_MODULES_PNPM_SEGMENT.test(normalized)) {
    normalized = normalized.replace(NODE_MODULES_PNPM_SEGMENT, 'node_modules/');
  } else {
    for (const root of repoRoots) {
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

const normalizeSymbolKey = (name: string): string =>
  name.replace(TS_UNIQUE_SYMBOL_KEY_PATTERN, '__@$1');

const normalizeTypeWithRoots = (rawType: string, repoRoots: readonly string[]): string =>
  rawType
    .replace(IMPORT_TYPE_PATH_PATTERN, (_match, importPath: string) =>
      `import("${normalizeImportPath(importPath, repoRoots)}")`)
    .replace(TS_UNIQUE_SYMBOL_KEY_PATTERN, '__@$1')
    .replace(/\s+/g, ' ')
    .trim();

export const normalizeTypeSignatureForTesting = (
  rawType: string,
  repoRoot: string = DEFAULT_REPO_ROOT,
): string => normalizeTypeWithRoots(rawType, createRepoRootPrefixes(repoRoot));

const declarationKindSummary = (flags: SymbolFlags, symbolName: string): string => {
  const names: string[] = [];
  for (const [label, mask] of DECLARATION_KIND_FLAGS) {
    if ((flags & mask) !== 0) names.push(label);
  }
  if (names.length === 0) {
    throw new Error(`Unrecognized TypeScript symbol flags (${flags}) for host export "${symbolName}"`);
  }
  return names.join('+');
};

const resolveEffectiveSymbol = (checker: Checker, exportSymbol: TsSymbol): TsSymbol => {
  const effective = (exportSymbol.flags & SymbolFlags.Alias) !== 0
    ? checker.getAliasedSymbol(exportSymbol)
    : exportSymbol;
  if (checker.isUnknownSymbol(effective)) {
    throw new Error(`Could not resolve aliased host export "${exportSymbol.name}"`);
  }
  return effective;
};

const formatTypePredicate = (
  checker: Checker,
  predicate: TypePredicate,
  repoRoots: readonly string[],
): string => {
  const typeStr = predicate.type
    ? normalizeTypeWithRoots(checker.typeToString(predicate.type, undefined, VALUE_TYPE_FLAGS), repoRoots)
    : '';
  switch (predicate.kind) {
  case TypePredicateKind.This:
    return `this is ${typeStr}`;
  case TypePredicateKind.Identifier:
    return `${predicate.parameterName} is ${typeStr}`;
  case TypePredicateKind.AssertsThis:
    return typeStr.length > 0 ? `asserts this is ${typeStr}` : 'asserts this';
  case TypePredicateKind.AssertsIdentifier:
    return typeStr.length > 0
      ? `asserts ${predicate.parameterName} is ${typeStr}`
      : `asserts ${predicate.parameterName}`;
  }
};

const formatSignature = (
  checker: Checker,
  signature: Signature,
  repoRoots: readonly string[],
): string => {
  const typeParams = signature.getTypeParameters();
  const formattedTypeParams = typeParams.map(tp => {
    const name = tp.getSymbol()?.name
      ?? normalizeTypeWithRoots(checker.typeToString(tp, undefined, VALUE_TYPE_FLAGS), repoRoots);
    const constraint = checker.getConstraintOfTypeParameter(tp);
    if (!constraint) return name;
    const constraintStr = normalizeTypeWithRoots(
      checker.typeToString(constraint, undefined, VALUE_TYPE_FLAGS),
      repoRoots,
    );
    return `${name} extends ${constraintStr}`;
  });
  const typeParamPrefix = formattedTypeParams.length > 0 ? `<${formattedTypeParams.join(',')}>` : '';

  const paramParts: string[] = [];
  const thisParam = signature.getThisParameter();
  if (thisParam) {
    const thisType = checker.getTypeOfSymbol(thisParam);
    if (thisType) {
      paramParts.push(
        `this:${normalizeTypeWithRoots(checker.typeToString(thisType, undefined, VALUE_TYPE_FLAGS), repoRoots)}`,
      );
    }
  }

  const params = signature.getParameters();
  for (let i = 0; i < params.length; i++) {
    const param = params[i]!;
    const isRest = signature.hasRestParameter && i === params.length - 1;
    const isOptional = !isRest && (param.flags & SymbolFlags.Optional) !== 0;
    const paramType = checker.getParameterType(signature, i) ?? checker.getTypeOfSymbol(param);
    const paramTypeStr = paramType
      ? normalizeTypeWithRoots(checker.typeToString(paramType, undefined, VALUE_TYPE_FLAGS), repoRoots)
      : 'unknown';
    paramParts.push(`${isRest ? '...' : ''}${param.name}${isOptional ? '?' : ''}:${paramTypeStr}`);
  }

  const predicate = checker.getTypePredicateOfSignature(signature);
  let returnStr: string;
  if (predicate) {
    returnStr = formatTypePredicate(checker, predicate, repoRoots);
  } else {
    const retType = checker.getReturnTypeOfSignature(signature);
    returnStr = retType
      ? normalizeTypeWithRoots(checker.typeToString(retType, undefined, VALUE_TYPE_FLAGS), repoRoots)
      : 'unknown';
  }

  const prefix = signature.isConstruct
    ? `${signature.isAbstract ? 'abstract ' : ''}new`
    : '';
  return `${prefix}${typeParamPrefix}(${paramParts.join(',')})=>${returnStr}`;
};

const formatIndexInfo = (
  checker: Checker,
  info: IndexInfo,
  repoRoots: readonly string[],
): string => {
  const keyStr = normalizeTypeWithRoots(checker.typeToString(info.keyType, undefined, VALUE_TYPE_FLAGS), repoRoots);
  const valStr = normalizeTypeWithRoots(checker.typeToString(info.valueType, undefined, VALUE_TYPE_FLAGS), repoRoots);
  return `${info.isReadonly ? 'readonly' : ''}[${keyStr}]:${valStr}`;
};

const formatTypeProperties = (
  checker: Checker,
  ownerName: string,
  props: readonly TsSymbol[],
  repoRoots: readonly string[],
): string => {
  const entries: string[] = [];
  for (const prop of props) {
    const propType = checker.getTypeOfSymbol(prop);
    if (!propType) {
      throw new Error(`Could not resolve property type for "${ownerName}.${prop.name}"`);
    }
    const propTypeStr = normalizeTypeWithRoots(
      checker.typeToString(propType, undefined, VALUE_TYPE_FLAGS),
      repoRoots,
    );
    const optionalMarker = (prop.flags & SymbolFlags.Optional) !== 0 ? '?' : '';
    entries.push(`${normalizeSymbolKey(prop.name)}${optionalMarker}:${propTypeStr}`);
  }
  entries.sort(compareCodeUnits);
  return `{${entries.join(';')}}`;
};

const appendStructuralTypeParts = (
  checker: Checker,
  ownerName: string,
  targetType: Type,
  repoRoots: readonly string[],
  parts: string[],
): void => {
  const props = checker.getPropertiesOfType(targetType);
  if (props.length > 0) {
    parts.push(`members=${formatTypeProperties(checker, ownerName, props, repoRoots)}`);
  }

  const callSigs = checker.getSignaturesOfType(targetType, SignatureKind.Call);
  if (callSigs.length > 0) {
    parts.push(`call=[${callSigs.map(sig => formatSignature(checker, sig, repoRoots)).join(';')}]`);
  }

  const constructSigs = checker.getSignaturesOfType(targetType, SignatureKind.Construct);
  if (constructSigs.length > 0) {
    parts.push(`construct=[${constructSigs.map(sig => formatSignature(checker, sig, repoRoots)).join(';')}]`);
  }

  const indexInfos = checker.getIndexInfosOfType(targetType);
  if (indexInfos.length > 0) {
    const formatted = indexInfos
      .map(info => formatIndexInfo(checker, info, repoRoots))
      .sort(compareCodeUnits);
    parts.push(`index=[${formatted.join(';')}]`);
  }
};

const hashSymbolSignature = (
  checker: Checker,
  exportSymbol: TsSymbol,
  effective: TsSymbol,
  repoRoots: readonly string[],
): string => {
  const parts: string[] = [`kind=${declarationKindSummary(effective.flags, exportSymbol.name)}`];

  if ((effective.flags & SymbolFlags.Value) !== 0) {
    const valueType = checker.getTypeOfSymbol(exportSymbol);
    if (!valueType) {
      throw new Error(`Could not resolve value type for host export "${exportSymbol.name}"`);
    }
    const valueStr = checker.typeToString(valueType, undefined, VALUE_TYPE_FLAGS);
    parts.push(`value=${normalizeTypeWithRoots(valueStr, repoRoots)}`);

    if ((effective.flags & SymbolFlags.Class) !== 0) {
      const ctorSigs = checker.getSignaturesOfType(valueType, SignatureKind.Construct);
      if (ctorSigs.length > 0) {
        parts.push(`ctor=[${ctorSigs.map(sig => formatSignature(checker, sig, repoRoots)).join(';')}]`);
      }
      // Inspect only own static exports declared on the class so ambient base
      // constructor augmentations (e.g. `@types/node`'s `ErrorConstructor`) do
      // not cause server vs web hash divergence for shared `Error` subclasses.
      const ownStatics = [...effective.getExports().values()].filter(prop => prop.name !== 'prototype');
      if (ownStatics.length > 0) {
        parts.push(`statics=${formatTypeProperties(checker, exportSymbol.name, ownStatics, repoRoots)}`);
      }
    }
  }

  if ((effective.flags & SymbolFlags.Type) !== 0) {
    const declaredType = checker.getDeclaredTypeOfSymbol(effective);
    const declaredStr = checker.typeToString(declaredType, undefined, TYPE_ALIAS_FLAGS);
    parts.push(`type=${normalizeTypeWithRoots(declaredStr, repoRoots)}`);

    if ((effective.flags & (SymbolFlags.Interface | SymbolFlags.Class)) !== 0) {
      appendStructuralTypeParts(checker, exportSymbol.name, declaredType, repoRoots, parts);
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

const supportsDefaultImport = (
  checker: Checker,
  sourceFile: SourceFile,
  diagnosticPositions: ReadonlySet<number>,
  index: number,
  specifier: string,
): boolean => {
  const stmt = sourceFile.statements[index];
  if (!stmt || !isImportDeclaration(stmt) || !stmt.importClause?.name) {
    throw new Error(`Unexpected AST structure for default import of "${specifier}"`);
  }
  for (const pos of diagnosticPositions) {
    if (pos >= stmt.pos && pos <= stmt.end) {
      return false;
    }
  }
  const type = checker.getTypeAtLocation(stmt.importClause.name);
  if (!type) {
    throw new Error(`Could not resolve default import type for "${specifier}"`);
  }
  return !type.isErrorType();
};

interface FingerprintedModule {
  readonly record: Readonly<Record<string, string>>;
  readonly runtimeKeys: ReadonlySet<string>;
}

const fingerprintModuleExports = (params: {
  readonly checker: Checker;
  readonly moduleSym: TsSymbol;
  readonly repoRoots: readonly string[];
  readonly includeTypeOnly: boolean;
  readonly syntheticDefaultCheck?: () => boolean;
}): FingerprintedModule => {
  const { checker, moduleSym, repoRoots, includeTypeOnly, syntheticDefaultCheck } = params;
  const exportedSymbols = checker.getExportsOfModule(moduleSym);
  const symbolHashes = new Map<string, string>();
  const runtimeSymbolHashes = new Map<string, string>();
  let hasExplicitDefaultExport = false;

  for (const exp of exportedSymbols) {
    if (exp.name === 'export=') continue;
    if (exp.name === 'default') hasExplicitDefaultExport = true;
    const effective = resolveEffectiveSymbol(checker, exp);
    const isRuntimeValue = (effective.flags & SymbolFlags.Value) !== 0;
    if (!includeTypeOnly && !isRuntimeValue) continue;

    const hash = hashSymbolSignature(checker, exp, effective, repoRoots);
    symbolHashes.set(exp.name, hash);
    if (isRuntimeValue) {
      runtimeSymbolHashes.set(exp.name, hash);
    }
  }

  // Namespace (`*`) fingerprint always covers runtime value exports only so
  // editing a pure TypeScript type never invalidates compiled plugin bundles
  // and stays consistent between runtime-only and full TS ABI tables.
  const sortedRuntimeEntries = [...runtimeSymbolHashes.entries()].sort(([a], [b]) => compareCodeUnits(a, b));
  const namespaceHash = shortSha256(
    sortedRuntimeEntries.map(([name, hash]) => `${name}=${hash}`).join('\n'),
  );
  symbolHashes.set('*', namespaceHash);
  runtimeSymbolHashes.set('*', namespaceHash);

  if (!hasExplicitDefaultExport && !symbolHashes.has('default') && syntheticDefaultCheck?.()) {
    const syntheticDefaultHash = shortSha256(`synthetic-default|${namespaceHash}`);
    symbolHashes.set('default', syntheticDefaultHash);
    runtimeSymbolHashes.set('default', syntheticDefaultHash);
  }

  const sortedRecord: Record<string, string> = {};
  for (const [name, hash] of [...symbolHashes.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
    sortedRecord[name] = hash;
  }
  return {
    record: sortedRecord,
    runtimeKeys: new Set(runtimeSymbolHashes.keys()),
  };
};

const mergeSharedSpecifierRecords = (
  specifier: string,
  serverResult: FingerprintedModule,
  webResult: FingerprintedModule,
): FingerprintedModule => {
  const allKeys = new Set([
    ...Object.keys(serverResult.record),
    ...Object.keys(webResult.record),
  ]);
  const parityErrors: string[] = [];
  const merged: Record<string, string> = {};

  for (const key of [...allKeys].sort(compareCodeUnits)) {
    const serverHash = serverResult.record[key];
    const webHash = webResult.record[key];
    const isRuntime = serverResult.runtimeKeys.has(key) || webResult.runtimeKeys.has(key);

    if (serverHash === undefined || webHash === undefined) {
      parityErrors.push(`${key}: server=${serverHash ?? '<missing>'} vs web=${webHash ?? '<missing>'}`);
      continue;
    }

    if (serverHash === webHash) {
      merged[key] = serverHash;
      continue;
    }

    if (isRuntime) {
      parityErrors.push(`${key}: server=${serverHash} vs web=${webHash}`);
      continue;
    }

    // Pure type-only exports can expand ambient globals differently under
    // `@types/node` vs `lib.dom.d.ts` (e.g. `hono/client#ClientRequestOptions`
    // referencing `typeof WebSocket`). Combine both hashes deterministically so
    // drift on either side still changes the ABI fingerprint.
    merged[key] = shortSha256(`server=${serverHash}|web=${webHash}`);
  }

  if (parityErrors.length > 0) {
    throw new Error(
      `Host compat parity mismatch between server and web probes for shared specifier "${specifier}":\n  - ${parityErrors.join('\n  - ')}`,
    );
  }

  return {
    record: merged,
    runtimeKeys: serverResult.runtimeKeys,
  };
};

export interface GenerateHostCompatOptions {
  readonly repoRoot?: string;
  readonly includeTypeOnly?: boolean;
}

export const generateHostCompatTable = (
  options: GenerateHostCompatOptions = {},
): HostCompatTable => {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const repoRoots = createRepoRootPrefixes(repoRoot);
  const includeTypeOnly = options.includeTypeOnly ?? false;

  // Probe the full server list under `gateway/plugins/runtime` and the full web
  // list (including shared specifiers) under `web/app` so web-side resolution
  // errors or server/web ABI drift are caught immediately.
  const probes: readonly SideProbeSpec[] = [
    {
      label: 'server',
      baseDir: resolve(repoRoot, 'gateway/plugins/runtime'),
      specifiers: HOST_SERVER_MODULE_SPECIFIERS,
    },
    {
      label: 'web',
      baseDir: resolve(repoRoot, 'web/app'),
      specifiers: HOST_WEB_MODULE_SPECIFIERS,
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

  const unsortedPackages = new Map<string, FingerprintedModule>();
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

        for (let i = 0; i < probe.specifiers.length; i++) {
          const specifier = probe.specifiers[i]!;
          const stmt = nsFile.statements[i];
          if (
            !stmt
            || !isImportDeclaration(stmt)
            || !stmt.importClause?.namedBindings
            || !isNamespaceImport(stmt.importClause.namedBindings)
          ) {
            throw new Error(`Unexpected AST structure for namespace import of "${specifier}"`);
          }

          const aliasSym = checker.getSymbolAtLocation(stmt.importClause.namedBindings.name);
          if (!aliasSym) {
            throw new Error(`Could not resolve symbol for whitelisted host specifier "${specifier}"`);
          }
          const moduleSym = checker.getAliasedSymbol(aliasSym);
          if (checker.isUnknownSymbol(moduleSym)) {
            throw new Error(`Resolved unknown module symbol for whitelisted host specifier "${specifier}"`);
          }

          const result = fingerprintModuleExports({
            checker,
            moduleSym,
            repoRoots,
            includeTypeOnly,
            syntheticDefaultCheck: () => supportsDefaultImport(checker, defFile, defDiagPositions, i, specifier),
          });

          const existing = unsortedPackages.get(specifier);
          if (existing !== undefined) {
            unsortedPackages.set(specifier, mergeSharedSpecifierRecords(specifier, existing, result));
          } else {
            unsortedPackages.set(specifier, result);
          }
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
    packages[specifier] = unsortedPackages.get(specifier)!.record;
  }

  return {
    hostContractEpoch: HOST_CONTRACT_EPOCH,
    packages,
  };
};

export const fingerprintModuleSourceForTesting = (
  moduleSource: string,
  options: { readonly includeTypeOnly?: boolean } = {},
): Readonly<Record<string, string>> => {
  const baseDir = resolve(DEFAULT_REPO_ROOT, 'tools/plugin-sdk');
  const repoRoots = createRepoRootPrefixes(DEFAULT_REPO_ROOT);
  const modPath = resolve(baseDir, '__floway_compat_fixture_mod__.ts');
  const probePath = resolve(baseDir, '__floway_compat_fixture_probe__.ts');
  const tsconfigPath = resolve(baseDir, '__floway_compat_fixture__.tsconfig.json');

  const virtualFiles: Record<string, string> = {
    [modPath]: moduleSource,
    [probePath]: 'import * as __ns from "./__floway_compat_fixture_mod__.ts";\nexport { __ns };\n',
    [tsconfigPath]: JSON.stringify({
      compilerOptions: {
        target: 'ESNext',
        module: 'ESNext',
        moduleResolution: 'bundler',
        allowImportingTsExtensions: true,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      files: ['__floway_compat_fixture_mod__.ts', '__floway_compat_fixture_probe__.ts'],
    }),
  };

  const overlayFs: FileSystem = {
    fileExists: fileName => (Object.hasOwn(virtualFiles, fileName) ? true : undefined),
    readFile: fileName => (Object.hasOwn(virtualFiles, fileName) ? virtualFiles[fileName] : undefined),
  };

  const api = new API({ cwd: baseDir, fs: overlayFs });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [tsconfigPath] });
    try {
      const project = snapshot.getProject(tsconfigPath);
      if (!project) throw new Error('Failed to open fixture TypeScript project');
      const diagnostics = project.program.getSemanticDiagnostics(probePath);
      if (diagnostics.length > 0) {
        throw new Error(`Fixture probe diagnostics: ${diagnostics.map(d => d.text).join('; ')}`);
      }
      const probeFile = project.program.getSourceFile(probePath);
      const stmt = probeFile?.statements[0];
      if (!stmt || !isImportDeclaration(stmt) || !stmt.importClause?.namedBindings || !isNamespaceImport(stmt.importClause.namedBindings)) {
        throw new Error('Unexpected AST structure in fixture probe');
      }
      const aliasSym = project.checker.getSymbolAtLocation(stmt.importClause.namedBindings.name);
      if (!aliasSym) throw new Error('Could not resolve fixture module symbol');
      const moduleSym = project.checker.getAliasedSymbol(aliasSym);
      return fingerprintModuleExports({
        checker: project.checker,
        moduleSym,
        repoRoots,
        includeTypeOnly: options.includeTypeOnly ?? false,
      }).record;
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
};

const formatObjectKey = (key: string): string =>
  VALID_IDENTIFIER_PATTERN.test(key) ? key : `'${key.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

const formatHostCompatModule = (table: HostCompatTable): string => {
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

const countTableEntries = (table: HostCompatTable): { readonly packageCount: number; readonly symbolCount: number } => ({
  packageCount: Object.keys(table.packages).length,
  symbolCount: Object.values(table.packages).reduce(
    (sum, symbols) => sum + Object.keys(symbols).length,
    0,
  ),
});

export interface HostCompatFileOptions {
  readonly repoRoot?: string;
  readonly outputPath?: string;
}

export interface CheckHostCompatFileResult {
  readonly outputPath: string;
  readonly table: HostCompatTable;
  readonly upToDate: boolean;
  readonly diffSummary: string;
  readonly packageCount: number;
  readonly symbolCount: number;
}

export interface WriteHostCompatFileResult {
  readonly outputPath: string;
  readonly table: HostCompatTable;
  readonly wrote: boolean;
  readonly packageCount: number;
  readonly symbolCount: number;
}

const prepareHostCompatOutput = (options: HostCompatFileOptions) => {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const outputPath = resolve(repoRoot, options.outputPath ?? DEFAULT_OUTPUT_REL_PATH);
  const table = generateHostCompatTable({ repoRoot, includeTypeOnly: false });
  const expectedContent = formatHostCompatModule(table);
  const existingContent = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '';
  const upToDate = existingContent === expectedContent;
  const counts = countTableEntries(table);
  return { outputPath, table, expectedContent, existingContent, upToDate, ...counts };
};

export const checkHostCompatFile = (
  options: HostCompatFileOptions = {},
): CheckHostCompatFileResult => {
  const state = prepareHostCompatOutput(options);
  return {
    outputPath: state.outputPath,
    table: state.table,
    upToDate: state.upToDate,
    diffSummary: state.upToDate ? '' : summarizeDrift(state.expectedContent, state.existingContent),
    packageCount: state.packageCount,
    symbolCount: state.symbolCount,
  };
};

export const writeHostCompatFile = (
  options: HostCompatFileOptions = {},
): WriteHostCompatFileResult => {
  const state = prepareHostCompatOutput(options);
  if (!state.upToDate) {
    writeFileSync(state.outputPath, state.expectedContent, 'utf8');
  }
  return {
    outputPath: state.outputPath,
    table: state.table,
    wrote: !state.upToDate,
    packageCount: state.packageCount,
    symbolCount: state.symbolCount,
  };
};
