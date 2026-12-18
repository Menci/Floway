import { unzipSync } from 'fflate';
import { parseSync, Visitor, type Expression } from 'oxc-parser';

import {
  collectDeclaredWebAssetPaths,
  isValidPluginArchivePath,
  PLUGIN_ID_PATTERN,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  readUnsupportedManifestSchemaVersion,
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
}

export interface PluginArchiveRawIdentity {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}

export type UnpackedPluginArchive =
  | {
    readonly sha256: string;
    readonly manifest: PluginManifest & { readonly server: PluginServerEntry };
    readonly entries: ReadonlyMap<string, Uint8Array>;
    readonly serverSource: string;
  }
  | {
    readonly sha256: string;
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
    || typeof raw.name !== 'string'
    || raw.name.length === 0
    || typeof raw.version !== 'string'
    || raw.version.length === 0
  ) {
    return null;
  }
  return {
    id: raw.id,
    name: raw.name,
    version: raw.version,
  };
};

const readStaticSpecifier = (node: Expression): string | undefined => {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? undefined;
  }
  return undefined;
};

export const scanPluginEntryModule = (entryPath: string, source: string): PluginEntryScanResult => {
  const parsed = parseSync(entryPath, source, { lang: 'js', sourceType: 'module' });
  const syntaxErrors = parsed.errors.map(error => error.message);
  const disallowedImports: PluginDisallowedImport[] = [];
  let hasTopLevelAwait = false;
  let nestedScopeDepth = 0;

  if (syntaxErrors.length === 0) {
    new Visitor({
      ImportDeclaration(node) {
        const specifier = node.source.value;
        disallowedImports.push({
          kind: 'static-import',
          specifier,
          message: `Disallowed static import from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
        });
      },
      ExportAllDeclaration(node) {
        const specifier = node.source.value;
        disallowedImports.push({
          kind: 'export-all',
          specifier,
          message: `Disallowed re-export from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
        });
      },
      ExportNamedDeclaration(node) {
        if (!node.source) return;
        const specifier = node.source.value;
        disallowedImports.push({
          kind: 'export-named',
          specifier,
          message: `Disallowed re-export from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
        });
      },
      ImportExpression(node) {
        const specifier = readStaticSpecifier(node.source);
        disallowedImports.push({
          kind: 'dynamic-import',
          ...(specifier !== undefined ? { specifier } : {}),
          message: specifier !== undefined
            ? `Disallowed dynamic import("${specifier}") in "${entryPath}". Plugins must not use dynamic import().`
            : `Disallowed dynamic import() expression in "${entryPath}". Plugins must not use dynamic import().`,
        });
      },
      FunctionDeclaration() {
        nestedScopeDepth += 1;
      },
      'FunctionDeclaration:exit'() {
        nestedScopeDepth -= 1;
      },
      FunctionExpression() {
        nestedScopeDepth += 1;
      },
      'FunctionExpression:exit'() {
        nestedScopeDepth -= 1;
      },
      ArrowFunctionExpression() {
        nestedScopeDepth += 1;
      },
      'ArrowFunctionExpression:exit'() {
        nestedScopeDepth -= 1;
      },
      StaticBlock() {
        nestedScopeDepth += 1;
      },
      'StaticBlock:exit'() {
        nestedScopeDepth -= 1;
      },
      AwaitExpression() {
        if (nestedScopeDepth === 0) hasTopLevelAwait = true;
      },
      ForOfStatement(node) {
        if (nestedScopeDepth === 0 && node.await) hasTopLevelAwait = true;
      },
      VariableDeclaration(node) {
        if (nestedScopeDepth === 0 && node.kind === 'await using') hasTopLevelAwait = true;
      },
    }).visit(parsed.program);
  }

  const hasDefaultFactory = syntaxErrors.length === 0 && parsed.program.body.some(statement =>
    statement.type === 'ExportDefaultDeclaration'
    && (
      statement.declaration.type === 'ArrowFunctionExpression'
      || statement.declaration.type === 'FunctionExpression'
      || statement.declaration.type === 'FunctionDeclaration'
    )
    && !statement.declaration.async
    && !statement.declaration.generator);

  return { syntaxErrors, disallowedImports, hasTopLevelAwait, hasDefaultFactory };
};

export const auditEntryModuleSource = (
  side: PluginSide,
  entryPath: string,
  source: string,
): readonly PluginDiagnosticItem[] => {
  const scan = scanPluginEntryModule(entryPath, source);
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
        auditDiagnostics.push({
          side: 'web',
          severity: 'error',
          code: 'LOAD_THROW',
          message: decodedLocale.error,
          detail: localePath,
        });
        continue;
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
      identity: {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
      },
      manifestJson: JSON.stringify(manifest),
      diagnostics: auditDiagnostics,
    };
  }

  if (manifest.server !== undefined) {
    return {
      ok: true,
      archive: {
        sha256,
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
      manifest: webOnlyManifest,
      entries,
    },
  };
};
