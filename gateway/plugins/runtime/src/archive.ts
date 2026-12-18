import { unzipSync } from 'fflate';
import { parseSync, Visitor } from 'oxc-parser';
import { ZodError } from 'zod';

import {
  isValidPluginArchivePath,
  parsePluginManifest,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginDiagnosticItem,
  type PluginManifest,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';
import { sha256Hex } from '@floway-dev/platform';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface UnpackedPluginArchive {
  readonly sha256: string;
  readonly manifest: PluginManifest;
  readonly entries: ReadonlyMap<string, Uint8Array>;
}

export type UnpackAndAuditPluginArchiveResult =
  | { readonly ok: true; readonly archive: UnpackedPluginArchive }
  | {
    readonly ok: false;
    readonly error: string;
    readonly sha256?: string;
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

const decodeUtf8 = (bytes: Uint8Array, label: string): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } => {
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

const auditEntryModuleSource = (
  side: PluginSide,
  entryPath: string,
  source: string,
): readonly PluginDiagnosticItem[] => {
  const diagnostics: PluginDiagnosticItem[] = [];
  const parsed = parseSync(entryPath, source, { lang: 'js', sourceType: 'module' });

  if (parsed.errors.length > 0) {
    const first = parsed.errors[0]!;
    diagnostics.push({
      side,
      severity: 'error',
      code: 'LOAD_THROW',
      message: `Syntax error in ${side} entry "${entryPath}": ${first.message}`,
      detail: first.message,
    });
    return diagnostics;
  }

  new Visitor({
    ImportDeclaration(node) {
      const specifier = node.source.value;
      diagnostics.push({
        side,
        severity: 'error',
        code: 'DISALLOWED_IMPORT',
        message: `Disallowed static import from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
        packageName: specifier,
        detail: entryPath,
      });
    },
    ExportAllDeclaration(node) {
      const specifier = node.source.value;
      diagnostics.push({
        side,
        severity: 'error',
        code: 'DISALLOWED_IMPORT',
        message: `Disallowed re-export from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
        packageName: specifier,
        detail: entryPath,
      });
    },
    ExportNamedDeclaration(node) {
      if (!node.source) return;
      const specifier = node.source.value;
      diagnostics.push({
        side,
        severity: 'error',
        code: 'DISALLOWED_IMPORT',
        message: `Disallowed re-export from "${specifier}" in "${entryPath}". Plugins must resolve host dependencies via the injected host import function.`,
        packageName: specifier,
        detail: entryPath,
      });
    },
    ImportExpression(node) {
      const specifier = node.source.type === 'Literal' && typeof node.source.value === 'string'
        ? node.source.value
        : undefined;
      diagnostics.push({
        side,
        severity: 'error',
        code: 'DISALLOWED_IMPORT',
        message: specifier !== undefined
          ? `Disallowed dynamic import("${specifier}") in "${entryPath}". Plugins must not use dynamic import().`
          : `Disallowed dynamic import() expression in "${entryPath}". Plugins must not use dynamic import().`,
        ...(specifier !== undefined ? { packageName: specifier } : {}),
        detail: entryPath,
      });
    },
  }).visit(parsed.program);

  return diagnostics;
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
    // ZIP tools often emit empty directory records ending with `/`. Validate
    // the parent directory path so traversal entries like `../` are still
    // rejected, and skip empty directory placeholders.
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

  if (
    typeof rawManifest === 'object'
    && rawManifest !== null
    && !Array.isArray(rawManifest)
    && 'schemaVersion' in rawManifest
    && (rawManifest as { schemaVersion?: unknown }).schemaVersion !== PLUGIN_MANIFEST_SCHEMA_VERSION
  ) {
    const rawRecord = rawManifest as Record<string, unknown>;
    const versionLabel = JSON.stringify(rawRecord.schemaVersion);
    const message = `Unsupported plugin manifest schemaVersion ${versionLabel}; host requires schemaVersion ${PLUGIN_MANIFEST_SCHEMA_VERSION}.`;
    return {
      ok: false,
      error: message,
      sha256,
      manifest: null,
      rawIdentity: extractRawIdentity(rawRecord),
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'UNSUPPORTED_MANIFEST_SCHEMA',
        message,
        detail: `schemaVersion=${versionLabel}`,
      }],
    };
  }

  let manifest: PluginManifest;
  try {
    manifest = parsePluginManifest(rawManifest);
  } catch (error) {
    const message = error instanceof ZodError
      ? `Invalid plugin manifest.json: ${error.issues[0]?.message ?? error.message}`
      : `Invalid plugin manifest.json: ${errorMessage(error)}`;
    return { ok: false, error: message, sha256, diagnostics: [] };
  }

  const declaredPaths: string[] = [];
  if (manifest.server !== undefined) {
    declaredPaths.push(manifest.server.entry);
  }
  if (manifest.web !== undefined) {
    declaredPaths.push(manifest.web.entry);
    for (const stylePath of manifest.web.styles ?? []) {
      declaredPaths.push(stylePath);
    }
    for (const localePath of Object.values(manifest.web.locales ?? {})) {
      declaredPaths.push(localePath);
    }
  }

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

  const auditDiagnostics: PluginDiagnosticItem[] = [];

  if (manifest.server !== undefined) {
    const decoded = decodeUtf8(entries.get(manifest.server.entry)!, manifest.server.entry);
    if (!decoded.ok) {
      return { ok: false, error: decoded.error, sha256, manifest, diagnostics: [] };
    }
    auditDiagnostics.push(...auditEntryModuleSource('server', manifest.server.entry, decoded.text));
  }

  if (manifest.web !== undefined) {
    const decoded = decodeUtf8(entries.get(manifest.web.entry)!, manifest.web.entry);
    if (!decoded.ok) {
      return { ok: false, error: decoded.error, sha256, manifest, diagnostics: [] };
    }
    auditDiagnostics.push(...auditEntryModuleSource('web', manifest.web.entry, decoded.text));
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
    },
  };
};
