import { parse as parseJs, type Program } from 'acorn';
import { unzipSync } from 'fflate';

import {
  collectDeclaredWebAssetPaths,
  isValidPluginArchivePath,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  pluginManifestSchema,
  readUnsupportedManifestSchemaVersion,
  type PluginDiagnosticItem,
  type PluginManifest,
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
  readonly hasDefaultFactory: boolean;
}

export interface UnpackedPluginArchive {
  readonly sha256: string;
  readonly manifest: PluginManifest;
  readonly entries: ReadonlyMap<string, Uint8Array>;
  readonly serverSource?: string;
}

export type UnpackAndAuditPluginArchiveResult =
  | { readonly ok: true; readonly archive: UnpackedPluginArchive }
  | {
    readonly ok: false;
    readonly error: string;
    readonly sha256: string;
    readonly manifest?: PluginManifest | null;
    readonly rawIdentity?: {
      readonly id: string;
      readonly name: string;
      readonly version: string;
    };
    readonly diagnostics: readonly PluginDiagnosticItem[];
  };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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

const extractRawIdentity = (raw: Record<string, unknown>) => ({
  id: typeof raw.id === 'string' ? raw.id : '',
  name: typeof raw.name === 'string' ? raw.name : '',
  version: typeof raw.version === 'string' ? raw.version : '',
});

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
      hasDefaultFactory: false,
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

  const hasDefaultFactory = program.body.some(statement =>
    statement.type === 'ExportDefaultDeclaration'
    && (
      statement.declaration.type === 'ArrowFunctionExpression'
      || statement.declaration.type === 'FunctionExpression'
      || statement.declaration.type === 'FunctionDeclaration'
    ));

  return { syntaxErrors: [], disallowedImports, hasDefaultFactory };
};

const auditEntryModuleSource = (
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

  return scan.disallowedImports.map(item => ({
    side,
    severity: 'error',
    code: 'DISALLOWED_IMPORT',
    message: item.message,
    ...(item.specifier !== undefined ? { packageName: item.specifier } : {}),
    detail: entryPath,
  }));
};

export const unpackPluginArchiveEntries = (
  bytes: Uint8Array,
): { readonly ok: true; readonly entries: Map<string, Uint8Array> } | { readonly ok: false; readonly error: string } => {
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
    return { ok: false, error: unpacked.error, sha256, diagnostics: [] };
  }
  const { entries } = unpacked;

  const manifestBytes = entries.get('manifest.json');
  if (manifestBytes === undefined) {
    return { ok: false, error: 'Plugin archive is missing "manifest.json"', sha256, diagnostics: [] };
  }

  const decodedManifest = decodeUtf8(manifestBytes, 'manifest.json');
  if (!decodedManifest.ok) {
    return { ok: false, error: decodedManifest.error, sha256, diagnostics: [] };
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(decodedManifest.text);
  } catch (error) {
    return {
      ok: false,
      error: `Plugin manifest.json is not valid JSON: ${errorMessage(error)}`,
      sha256,
      diagnostics: [],
    };
  }

  const unsupportedSchemaVersion = readUnsupportedManifestSchemaVersion(rawManifest);
  if (unsupportedSchemaVersion !== null) {
    const message = `Unsupported plugin manifest schemaVersion ${unsupportedSchemaVersion}; host requires schemaVersion ${PLUGIN_MANIFEST_SCHEMA_VERSION}.`;
    return {
      ok: false,
      error: message,
      sha256,
      manifest: null,
      rawIdentity: extractRawIdentity(rawManifest as Record<string, unknown>),
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
        message,
        detail: `schemaVersion=${unsupportedSchemaVersion}`,
      }],
    };
  }

  const parsedManifest = pluginManifestSchema.safeParse(rawManifest);
  if (!parsedManifest.success) {
    const message = `Invalid plugin manifest.json: ${parsedManifest.error.issues[0]?.message ?? parsedManifest.error.message}`;
    return { ok: false, error: message, sha256, diagnostics: [] };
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
      return { ok: false, error: decoded.error, sha256, manifest, diagnostics: [] };
    }
    if (side === 'server') serverSource = decoded.text;
    auditDiagnostics.push(...auditEntryModuleSource(side, entryPath, decoded.text));
  }

  if (auditDiagnostics.length > 0) {
    return {
      ok: false,
      error: auditDiagnostics[0]!.message,
      sha256,
      manifest,
      diagnostics: auditDiagnostics,
    };
  }

  return {
    ok: true,
    archive: {
      sha256,
      manifest,
      entries,
      ...(serverSource !== undefined ? { serverSource } : {}),
    },
  };
};
