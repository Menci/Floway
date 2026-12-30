import {
  parse as parseJs,
  type ArrowFunctionExpression,
  type ExportDefaultDeclaration,
  type Expression,
  type FunctionDeclaration,
  type FunctionExpression,
  type Program,
  type ReturnStatement,
} from 'acorn';
import { unzipSync } from 'fflate';

import {
  collectDeclaredWebAssetPaths,
  isValidPluginArchivePath,
  parsePluginLocalizedText,
  PLUGIN_ID_PATTERN,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  readUnsupportedManifestSchemaVersion,
  resolvePluginLocalizedText,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginServerEntry,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';
import { sha256Hex } from '@floway-dev/platform';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface PluginDisallowedImport {
  readonly kind: 'static-import' | 'export-all' | 'export-named' | 'dynamic-import';
  readonly specifier?: string;
  readonly message: string;
}

export interface PluginEntryScanResult {
  readonly syntaxErrors: readonly string[];
  readonly disallowedImports: readonly PluginDisallowedImport[];
  readonly hasTopLevelAwait: boolean;
  readonly hasDefaultFactory: boolean;
  readonly missingSetupExport: boolean;
}

export interface PluginArchiveRawIdentity {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}

export type UnpackedPluginArchive =
  | {
    readonly sha256: string;
    readonly identity: PluginArchiveRawIdentity;
    readonly manifest: PluginManifest & { readonly server: PluginServerEntry };
    readonly entries: ReadonlyMap<string, Uint8Array>;
    readonly serverSource: string;
  }
  | {
    readonly sha256: string;
    readonly identity: PluginArchiveRawIdentity;
    readonly manifest: Omit<PluginManifest, 'server'> & { readonly server?: never };
    readonly entries: ReadonlyMap<string, Uint8Array>;
    readonly serverSource?: never;
  };

export type UnpackPluginArchiveEntriesResult =
  | { readonly ok: true; readonly entries: Map<string, Uint8Array> }
  | { readonly ok: false; readonly error: string };

export type UnpackAndAuditPluginArchiveResult =
  | {
    readonly ok: true;
    readonly archive: UnpackedPluginArchive;
  }
  | {
    readonly ok: false;
    readonly kind: 'rejected';
    readonly error: string;
    readonly sha256: string;
    readonly manifest: PluginManifest | null;
    readonly diagnostics: readonly PluginDiagnosticItem[];
  }
  | {
    readonly ok: false;
    readonly kind: 'incompatible';
    readonly error: string;
    readonly sha256: string;
    readonly manifest: PluginManifest | null;
    readonly identity: PluginArchiveRawIdentity;
    readonly manifestJson: string;
    readonly diagnostics: readonly PluginDiagnosticItem[];
  };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const decodeUtf8 = (
  bytes: Uint8Array,
  label: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } => {
  try {
    return { ok: true, text: utf8Decoder.decode(bytes) };
  } catch (error) {
    return { ok: false, error: `Archive entry "${label}" is not valid UTF-8: ${errorMessage(error)}` };
  }
};

const extractRawIdentity = (raw: unknown): PluginArchiveRawIdentity | null => {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'string'
    || !PLUGIN_ID_PATTERN.test(raw.id)
    || typeof raw.version !== 'string'
    || raw.version.length === 0
  ) {
    return null;
  }
  const parsedName = parsePluginLocalizedText(raw.name);
  if (!parsedName.ok) return null;
  return {
    id: raw.id,
    name: resolvePluginLocalizedText(parsedName.value, 'en'),
    version: raw.version,
  };
};

interface EstreeNodeLike {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isEstreeNode = (value: unknown): value is EstreeNodeLike =>
  typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';

const readStaticSpecifier = (node: unknown): string | undefined => {
  if (!isEstreeNode(node)) return undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') {
    const expressions = node.expressions as readonly unknown[];
    const quasis = node.quasis as readonly { readonly value: { readonly cooked: string | null } }[];
    if (expressions.length === 0 && quasis.length === 1) {
      return quasis[0]!.value.cooked ?? undefined;
    }
  }
  return undefined;
};

const readStringSourceValue = (node: EstreeNodeLike): string | undefined => {
  const source = node.source;
  if (isEstreeNode(source) && source.type === 'Literal' && typeof source.value === 'string') {
    return source.value;
  }
  return undefined;
};

const SKIPPED_TLA_SUBTREE_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'StaticBlock',
]);

const SKIPPED_RETURN_SUBTREE_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ClassDeclaration',
  'ClassExpression',
]);

const AST_METADATA_KEYS = new Set(['type', 'start', 'end', 'loc', 'range']);

const pushAstChildren = (node: object, stack: unknown[]): void => {
  for (const [key, child] of Object.entries(node)) {
    if (AST_METADATA_KEYS.has(key)) continue;
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isEstreeNode(item)) stack.push(item);
      }
    } else if (isEstreeNode(child)) {
      stack.push(child);
    }
  }
};

type FactoryFunctionNode = ArrowFunctionExpression | FunctionExpression | FunctionDeclaration;

const isFactoryFunctionNode = (
  declaration: ExportDefaultDeclaration['declaration'],
): declaration is FactoryFunctionNode =>
  (
    declaration.type === 'ArrowFunctionExpression'
    || declaration.type === 'FunctionExpression'
    || declaration.type === 'FunctionDeclaration'
  )
  && !declaration.async
  && !declaration.generator;

const isStaticObjectWithoutSetup = (expr: Expression | null | undefined): boolean => {
  if (expr?.type !== 'ObjectExpression') return false;
  for (const prop of expr.properties) {
    if (prop.type !== 'Property') return false;
    const { key } = prop;
    if (prop.computed) {
      if (key.type !== 'Literal') return false;
      if (key.value === 'setup') return false;
      continue;
    }
    if (
      (key.type === 'Identifier' && key.name === 'setup')
      || (key.type === 'Literal' && key.value === 'setup')
    ) {
      return false;
    }
  }
  return true;
};

const detectMissingSetupExport = (factoryDecl: FactoryFunctionNode): boolean => {
  const { body } = factoryDecl;
  if (body.type !== 'BlockStatement') {
    return isStaticObjectWithoutSetup(body);
  }

  const returnArgs: Array<Expression | null | undefined> = [];
  const stack: unknown[] = [...body.body];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!isEstreeNode(current)) continue;
    if (SKIPPED_RETURN_SUBTREE_TYPES.has(current.type)) continue;
    if (current.type === 'ReturnStatement') {
      returnArgs.push((current as unknown as ReturnStatement).argument);
      continue;
    }
    pushAstChildren(current, stack);
  }

  return returnArgs.length > 0 && returnArgs.every(isStaticObjectWithoutSetup);
};

const detectTopLevelAwait = (root: unknown): boolean => {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!isEstreeNode(current)) continue;
    if (SKIPPED_TLA_SUBTREE_TYPES.has(current.type)) continue;
    if (
      current.type === 'AwaitExpression'
      || (current.type === 'ForOfStatement' && current.await === true)
      || (current.type === 'VariableDeclaration' && current.kind === 'await using')
    ) {
      return true;
    }
    if (current.type === 'PropertyDefinition' || current.type === 'MethodDefinition') {
      // Computed keys and decorators evaluate at class definition time (module top level);
      // field initializers and method bodies run in nested scopes.
      if (current.computed === true) stack.push(current.key);
      if (Array.isArray(current.decorators)) {
        for (const decorator of current.decorators) stack.push(decorator);
      }
      continue;
    }
    pushAstChildren(current, stack);
  }
  return false;
};

const requireStringSourceValue = (node: EstreeNodeLike): string => {
  const value = readStringSourceValue(node);
  if (value === undefined) {
    throw new Error(`Expected string literal source on ${node.type}`);
  }
  return value;
};

export const scanPluginEntryModule = (entryPath: string, source: string): PluginEntryScanResult => {
  let program: Program;
  try {
    program = parseJs(source, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch (error) {
    return {
      syntaxErrors: [errorMessage(error)],
      disallowedImports: [],
      hasTopLevelAwait: false,
      hasDefaultFactory: false,
      missingSetupExport: false,
    };
  }

  const disallowedImports: PluginDisallowedImport[] = [];
  const stack: unknown[] = [...program.body].reverse();

  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i]);
      continue;
    }
    if (!isEstreeNode(current)) continue;

    if (current.type === 'ImportDeclaration') {
      const specifier = requireStringSourceValue(current);
      disallowedImports.push({
        kind: 'static-import',
        specifier,
        message: `Disallowed static import from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
      });
    } else if (current.type === 'ExportAllDeclaration') {
      const specifier = requireStringSourceValue(current);
      disallowedImports.push({
        kind: 'export-all',
        specifier,
        message: `Disallowed re-export from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
      });
    } else if (current.type === 'ExportNamedDeclaration') {
      const specifier = readStringSourceValue(current);
      if (specifier !== undefined) {
        disallowedImports.push({
          kind: 'export-named',
          specifier,
          message: `Disallowed re-export from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
        });
      }
    } else if (current.type === 'ImportExpression') {
      const specifier = readStaticSpecifier(current.source);
      disallowedImports.push({
        kind: 'dynamic-import',
        ...(specifier !== undefined ? { specifier } : {}),
        message: specifier !== undefined
          ? `Disallowed dynamic import("${specifier}") in "${entryPath}". Plugins must not use dynamic import().`
          : `Disallowed dynamic import() expression in "${entryPath}". Plugins must not use dynamic import().`,
      });
    }

    const keys = Object.keys(current);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const child = current[keys[i]!];
      if (child !== null && typeof child === 'object') stack.push(child);
    }
  }

  const hasTopLevelAwait = detectTopLevelAwait(program);

  let defaultFactory: FactoryFunctionNode | undefined;
  for (const statement of program.body) {
    if (statement.type === 'ExportDefaultDeclaration' && isFactoryFunctionNode(statement.declaration)) {
      defaultFactory = statement.declaration;
      break;
    }
  }
  const hasDefaultFactory = defaultFactory !== undefined;
  const missingSetupExport = defaultFactory !== undefined && detectMissingSetupExport(defaultFactory);

  return { syntaxErrors: [], disallowedImports, hasTopLevelAwait, hasDefaultFactory, missingSetupExport };
};

const collectFactoryAuditDiagnostics = (
  side: PluginSide,
  entryPath: string,
  scan: PluginEntryScanResult,
): PluginDiagnosticItem[] => {
  if (scan.syntaxErrors.length > 0) {
    const first = scan.syntaxErrors[0]!;
    return [{
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message: `Syntax error in ${side} entry "${entryPath}": ${first}`,
      detail: first,
    }];
  }

  const diagnostics: PluginDiagnosticItem[] = scan.disallowedImports.map(item => ({
    side,
    severity: 'error',
    code: 'DISALLOWED_IMPORT',
    message: item.message,
    ...(item.specifier !== undefined ? { packageName: item.specifier } : {}),
    detail: entryPath,
  }));

  if (scan.hasTopLevelAwait) {
    diagnostics.push({
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message: 'Top-level await is not allowed in plugin entries',
      detail: entryPath,
    });
  }

  if (!scan.hasDefaultFactory) {
    diagnostics.push({
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message: `Plugin ${side} entry "${entryPath}" must default-export a synchronous factory function.`,
      detail: entryPath,
    });
  }

  return diagnostics;
};

export const auditFactoryModuleSource = (
  side: PluginSide,
  entryPath: string,
  source: string,
): readonly PluginDiagnosticItem[] =>
  collectFactoryAuditDiagnostics(side, entryPath, scanPluginEntryModule(entryPath, source));

export const auditEntryModuleSource = (
  side: PluginSide,
  entryPath: string,
  source: string,
): readonly PluginDiagnosticItem[] => {
  const scan = scanPluginEntryModule(entryPath, source);
  const diagnostics = collectFactoryAuditDiagnostics(side, entryPath, scan);
  if (scan.syntaxErrors.length === 0 && scan.hasDefaultFactory && scan.missingSetupExport) {
    diagnostics.push({
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message: `Plugin ${side} entry "${entryPath}" factory must return an object with a named "setup" export (use "export const setup = ..." instead of "export default { setup }").`,
      detail: entryPath,
    });
  }
  return diagnostics;
};

export const unpackPluginArchiveEntries = (
  bytes: Uint8Array,
): UnpackPluginArchiveEntriesResult => {
  let rawEntries: Record<string, Uint8Array>;
  try {
    rawEntries = unzipSync(bytes);
  } catch (error) {
    return { ok: false, error: `Invalid plugin ZIP archive: ${errorMessage(error)}` };
  }

  const entries = new Map<string, Uint8Array>();
  for (const [rawPath, content] of Object.entries(rawEntries)) {
    // ZIP writers often emit empty directory records ending with `/`. Validate
    // the stripped path so traversal entries are still rejected, then skip them.
    if (rawPath.endsWith('/')) {
      const dirPath = rawPath.slice(0, -1);
      if (!isValidPluginArchivePath(dirPath) || content.byteLength > 0) {
        return { ok: false, error: `Invalid archive entry path: "${rawPath}"` };
      }
      continue;
    }
    if (!isValidPluginArchivePath(rawPath)) {
      return { ok: false, error: `Invalid archive entry path: "${rawPath}"` };
    }
    entries.set(rawPath, content);
  }

  return { ok: true, entries };
};

export const unpackAndAuditPluginArchive = async (
  bytes: Uint8Array,
): Promise<UnpackAndAuditPluginArchiveResult> => {
  const sha256 = await sha256Hex(bytes);

  const unpacked = unpackPluginArchiveEntries(bytes);
  if (!unpacked.ok) {
    return { ok: false, kind: 'rejected', error: unpacked.error, sha256, manifest: null, diagnostics: [] };
  }
  const { entries } = unpacked;

  const manifestBytes = entries.get('manifest.json');
  if (manifestBytes === undefined) {
    return { ok: false, kind: 'rejected', error: 'Plugin archive is missing "manifest.json"', sha256, manifest: null, diagnostics: [] };
  }

  const decodedManifest = decodeUtf8(manifestBytes, 'manifest.json');
  if (!decodedManifest.ok) {
    return { ok: false, kind: 'rejected', error: decodedManifest.error, sha256, manifest: null, diagnostics: [] };
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(decodedManifest.text);
  } catch (error) {
    return {
      ok: false,
      kind: 'rejected',
      error: `Plugin manifest.json is not valid JSON: ${errorMessage(error)}`,
      sha256,
      manifest: null,
      diagnostics: [],
    };
  }

  const unsupportedSchemaVersion = readUnsupportedManifestSchemaVersion(rawManifest);
  if (unsupportedSchemaVersion !== null) {
    const message = `Unsupported plugin manifest schemaVersion ${unsupportedSchemaVersion}; host requires schemaVersion ${PLUGIN_MANIFEST_SCHEMA_VERSION}.`;
    const diagnostics: readonly PluginDiagnosticItem[] = [{
      side: 'server',
      severity: 'error',
      code: 'UNSUPPORTED_MANIFEST_SCHEMA',
      message,
      detail: `schemaVersion=${unsupportedSchemaVersion}`,
    }];
    const identity = extractRawIdentity(rawManifest);
    if (identity === null) {
      return {
        ok: false,
        kind: 'rejected',
        error: message,
        sha256,
        manifest: null,
        diagnostics,
      };
    }
    return {
      ok: false,
      kind: 'incompatible',
      error: message,
      sha256,
      manifest: null,
      identity,
      manifestJson: decodedManifest.text,
      diagnostics,
    };
  }

  const parsedManifest = pluginManifestSchema.safeParse(rawManifest);
  if (!parsedManifest.success) {
    const message = `Invalid plugin manifest.json: ${parsedManifest.error.issues[0].message}`;
    return { ok: false, kind: 'rejected', error: message, sha256, manifest: null, diagnostics: [] };
  }
  const manifest: PluginManifest = parsedManifest.data;
  const identity: PluginArchiveRawIdentity = {
    id: manifest.id,
    name: resolvePluginLocalizedText(manifest.name, 'en'),
    version: manifest.version,
  };

  const declaredPaths: string[] = [
    ...(manifest.server !== undefined ? [manifest.server.entry] : []),
    ...collectDeclaredWebAssetPaths(manifest),
  ];

  for (const path of declaredPaths) {
    if (!entries.has(path)) {
      return {
        ok: false,
        kind: 'rejected',
        error: `Plugin archive is missing declared file "${path}"`,
        sha256,
        manifest,
        diagnostics: [],
      };
    }
  }

  const entryTargets: readonly { readonly side: PluginSide; readonly entryPath: string }[] = [
    ...(manifest.server !== undefined ? [{ side: 'server' as const, entryPath: manifest.server.entry }] : []),
    ...(manifest.web !== undefined ? [{ side: 'web' as const, entryPath: manifest.web.entry }] : []),
  ];

  const auditDiagnostics: PluginDiagnosticItem[] = [];
  let serverSource: string | undefined;

  for (const { side, entryPath } of entryTargets) {
    const decoded = decodeUtf8(entries.get(entryPath)!, entryPath);
    if (!decoded.ok) {
      return { ok: false, kind: 'rejected', error: decoded.error, sha256, manifest, diagnostics: [] };
    }
    if (side === 'server') serverSource = decoded.text;
    auditDiagnostics.push(...auditEntryModuleSource(side, entryPath, decoded.text));
  }

  if (manifest.web?.locales !== undefined) {
    for (const [locale, localePath] of Object.entries(manifest.web.locales)) {
      const decodedLocale = decodeUtf8(entries.get(localePath)!, localePath);
      if (!decodedLocale.ok) {
        return { ok: false, kind: 'rejected', error: decodedLocale.error, sha256, manifest, diagnostics: [] };
      }
      let parsedLocale: unknown;
      try {
        parsedLocale = JSON.parse(decodedLocale.text);
      } catch (error) {
        auditDiagnostics.push({
          side: 'web',
          severity: 'error',
          code: 'LOAD_THROW',
          message: `Invalid JSON in web locale "${locale}" file "${localePath}": ${errorMessage(error)}`,
          detail: localePath,
        });
        continue;
      }
      if (!isPlainObject(parsedLocale)) {
        auditDiagnostics.push({
          side: 'web',
          severity: 'error',
          code: 'LOAD_THROW',
          message: `Declared web locale "${locale}" file "${localePath}" must contain a JSON object.`,
          detail: localePath,
        });
      }
    }
  }

  if (auditDiagnostics.length > 0) {
    return {
      ok: false,
      kind: 'incompatible',
      error: auditDiagnostics[0]!.message,
      sha256,
      manifest,
      identity,
      manifestJson: JSON.stringify(manifest),
      diagnostics: auditDiagnostics,
    };
  }

  if (manifest.server !== undefined) {
    return {
      ok: true,
      archive: {
        sha256,
        identity,
        manifest: { ...manifest, server: manifest.server },
        entries,
        serverSource: serverSource!,
      },
    };
  }

  const { server: _omittedServer, ...webOnlyManifest } = manifest;
  return {
    ok: true,
    archive: {
      sha256,
      identity,
      manifest: webOnlyManifest,
      entries,
    },
  };
};
