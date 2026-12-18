import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { strFromU8, unzipSync } from 'fflate';

import { buildAdminAuthHeaders, loadFlowayEnv, type LoadFlowayEnvOptions } from './env.ts';
import {
  parsePluginManifest,
  PLUGIN_ARCHIVE_EXTENSION,
  type PluginDiagnosticItem,
  type PluginRuntimeReport,
  type PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

export interface UploadPluginOptions extends LoadFlowayEnvOptions {
  readonly archivePath?: string;
  readonly dryRun?: boolean;
  readonly upgrade?: boolean;
  readonly pluginId?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface UploadPluginResult {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly endpoint: string;
  readonly archivePath: string;
  readonly report: PluginRuntimeReport | null;
  readonly error: string | null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly inUse: readonly PluginUsageRef[];
}

const discoverArchivePath = (cwd: string): string => {
  const distDir = resolve(cwd, 'dist');
  if (!existsSync(distDir)) {
    throw new Error(
      `No archive path specified and "${distDir}" does not exist. Run \`floway-plugin build\` or pass <file.flwplg>.`,
    );
  }
  const archives = readdirSync(distDir)
    .filter(name => name.endsWith(PLUGIN_ARCHIVE_EXTENSION))
    .sort();
  if (archives.length === 0) {
    throw new Error(
      `No ${PLUGIN_ARCHIVE_EXTENSION} archive found in "${distDir}". Run \`floway-plugin build\` first.`,
    );
  }
  if (archives.length > 1) {
    throw new Error(
      `Multiple ${PLUGIN_ARCHIVE_EXTENSION} archives found in "${distDir}": ${archives.join(', ')}. Pass an explicit path.`,
    );
  }
  return join(distDir, archives[0]!);
};

const readArchivePluginId = (bytes: Uint8Array, archivePath: string): string => {
  const entries = unzipSync(bytes);
  const manifestBytes = entries['manifest.json'];
  if (!manifestBytes) {
    throw new Error(`Archive "${archivePath}" is missing manifest.json.`);
  }
  const manifest = parsePluginManifest(JSON.parse(strFromU8(manifestBytes)));
  return manifest.id;
};

interface PluginErrorResponse {
  readonly error?: string;
  readonly diagnostics?: readonly PluginDiagnosticItem[];
  readonly inUse?: readonly PluginUsageRef[];
}

const isRuntimeReport = (value: unknown): value is PluginRuntimeReport =>
  typeof value === 'object'
  && value !== null
  && typeof (value as { id?: unknown }).id === 'string'
  && typeof (value as { status?: unknown }).status === 'string'
  && Array.isArray((value as { diagnostics?: unknown }).diagnostics);

export const uploadPluginArchive = async (
  options: UploadPluginOptions = {},
): Promise<UploadPluginResult> => {
  const cwd = resolve(options.cwd ?? process.cwd());
  const connection = loadFlowayEnv(options);

  const archivePath = options.archivePath !== undefined
    ? resolve(cwd, options.archivePath)
    : discoverArchivePath(cwd);
  if (!existsSync(archivePath)) {
    throw new Error(`Plugin archive not found: ${archivePath}`);
  }

  const bytes = new Uint8Array(readFileSync(archivePath));
  const dryRun = options.dryRun === true;
  const upgrade = options.upgrade === true;

  const trimmedPluginId = options.pluginId?.trim();
  let targetPluginId = trimmedPluginId !== undefined && trimmedPluginId.length > 0 ? trimmedPluginId : undefined;
  if (upgrade && targetPluginId === undefined) {
    targetPluginId = readArchivePluginId(bytes, archivePath);
  }

  let endpoint: string;
  let method: 'POST' | 'PUT';
  if (dryRun) {
    const query = targetPluginId !== undefined
      ? `?existingPluginId=${encodeURIComponent(targetPluginId)}`
      : '';
    endpoint = `${connection.url}/api/plugins/validate${query}`;
    method = 'POST';
  } else if (upgrade) {
    endpoint = `${connection.url}/api/plugins/${encodeURIComponent(targetPluginId!)}`;
    method = 'PUT';
  } else {
    endpoint = `${connection.url}/api/plugins`;
    method = 'POST';
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(endpoint, {
    method,
    headers: buildAdminAuthHeaders(connection.adminKey, {
      'content-type': 'application/octet-stream',
    }),
    body: bytes,
  });

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (response.ok && isRuntimeReport(parsed)) {
    const ok = dryRun ? parsed.status !== 'incompatible' : true;
    return {
      ok,
      statusCode: response.status,
      endpoint,
      archivePath,
      report: parsed,
      error: null,
      diagnostics: parsed.diagnostics,
      inUse: parsed.inUse,
    };
  }

  const errBody = (parsed !== null && typeof parsed === 'object' ? parsed : {}) as PluginErrorResponse;
  return {
    ok: false,
    statusCode: response.status,
    endpoint,
    archivePath,
    report: null,
    error: errBody.error ?? (rawText.trim() || `HTTP ${response.status}`),
    diagnostics: errBody.diagnostics ?? [],
    inUse: errBody.inUse ?? [],
  };
};
