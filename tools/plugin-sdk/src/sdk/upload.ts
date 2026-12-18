import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { discoverSinglePluginArchive } from './checker.ts';
import {
  buildAdminAuthHeaders,
  extractHttpErrorMessage,
  loadFlowayAdminConfig,
  type LoadFlowayAdminOptions,
} from './env.ts';
import type {
  PluginDiagnosticItem,
  PluginRuntimeReport,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

export interface UploadPluginOptions extends LoadFlowayAdminOptions {
  readonly archivePath?: string;
  readonly dryRun?: boolean;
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

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPluginUsageRef = (value: unknown): value is PluginUsageRef =>
  isPlainObject(value)
  && typeof value.contributionType === 'string'
  && typeof value.contributionId === 'string'
  && typeof value.resourceId === 'string'
  && typeof value.resourceName === 'string';

const isPluginDiagnosticItem = (value: unknown): value is PluginDiagnosticItem =>
  isPlainObject(value)
  && (value.side === 'server' || value.side === 'web')
  && (value.severity === 'error' || value.severity === 'warning')
  && typeof value.code === 'string'
  && typeof value.message === 'string';

const parseUsageRefs = (raw: unknown): readonly PluginUsageRef[] =>
  Array.isArray(raw) ? raw.filter(isPluginUsageRef) : [];

const parseDiagnostics = (raw: unknown): readonly PluginDiagnosticItem[] =>
  Array.isArray(raw) ? raw.filter(isPluginDiagnosticItem) : [];

const VALID_OVERALL_STATUSES = new Set(['active', 'partial', 'incompatible', 'disabled']);

const isRuntimeReport = (value: unknown): value is PluginRuntimeReport =>
  isPlainObject(value)
  && typeof value.id === 'string'
  && value.id.length > 0
  && typeof value.name === 'string'
  && typeof value.version === 'string'
  && typeof value.status === 'string'
  && VALID_OVERALL_STATUSES.has(value.status)
  && typeof value.serverStatus === 'string'
  && typeof value.webStatus === 'string'
  && Array.isArray(value.diagnostics)
  && value.diagnostics.every(isPluginDiagnosticItem)
  && Array.isArray(value.inUse)
  && value.inUse.every(isPluginUsageRef);

export const uploadPluginArchive = async (
  options: UploadPluginOptions = {},
): Promise<UploadPluginResult> => {
  const cwd = resolve(options.cwd ?? process.cwd());
  const connection = loadFlowayAdminConfig(options);

  const archivePath = options.archivePath !== undefined
    ? resolve(cwd, options.archivePath)
    : discoverSinglePluginArchive(resolve(cwd, 'dist'));
  if (!existsSync(archivePath)) {
    throw new Error(`Plugin archive not found: ${archivePath}`);
  }

  const bytes = new Uint8Array(readFileSync(archivePath));
  const dryRun = options.dryRun === true;
  const endpoint = dryRun
    ? `${connection.url}/api/plugins/validate`
    : `${connection.url}/api/plugins`;

  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(endpoint, {
    method: 'POST',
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

  if (response.ok) {
    if (!isRuntimeReport(parsed)) {
      return {
        ok: false,
        statusCode: response.status,
        endpoint,
        archivePath,
        report: null,
        error: 'Floway plugin endpoint returned an invalid runtime report payload.',
        diagnostics: [],
        inUse: [],
      };
    }

    const hasErrorDiagnostics = parsed.diagnostics.some(diag => diag.severity === 'error');
    const ok = parsed.status !== 'incompatible' && parsed.status !== 'partial' && !hasErrorDiagnostics;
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

  const errObj = isPlainObject(parsed) ? parsed : {};
  return {
    ok: false,
    statusCode: response.status,
    endpoint,
    archivePath,
    report: null,
    error: extractHttpErrorMessage(response.status, parsed, rawText),
    diagnostics: parseDiagnostics(errObj.diagnostics),
    inUse: parseUsageRefs(errObj.inUse),
  };
};
