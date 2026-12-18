import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

export interface FlowayConnectionConfig {
  readonly url: string;
  readonly adminKey: string;
}

export interface LoadFlowayEnvOptions {
  readonly cwd?: string;
  readonly url?: string;
  readonly adminKey?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const normalizeBaseUrl = (raw: string): string => {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid FLOWAY_URL "${raw}". Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid FLOWAY_URL "${raw}". Protocol must be http: or https:.`);
  }
  return trimmed.replace(/\/+$/, '');
};

export const loadFlowayEnv = (options: LoadFlowayEnvOptions = {}): FlowayConnectionConfig => {
  const cwd = resolve(options.cwd ?? process.cwd());
  const envPath = resolve(cwd, '.env');
  const dotEnv = existsSync(envPath)
    ? parseEnv(readFileSync(envPath, 'utf8'))
    : {};

  const envSource = options.env ?? process.env;
  const rawUrl = options.url ?? envSource.FLOWAY_URL ?? dotEnv.FLOWAY_URL ?? '';
  if (rawUrl.trim().length === 0) {
    throw new Error(
      'Missing FLOWAY_URL. Set FLOWAY_URL in .env (see .env.example) or pass --url <url>.',
    );
  }

  const adminKey = (options.adminKey ?? envSource.FLOWAY_ADMIN_KEY ?? dotEnv.FLOWAY_ADMIN_KEY ?? '').trim();
  return {
    url: normalizeBaseUrl(rawUrl),
    adminKey,
  };
};

export const buildAdminAuthHeaders = (
  adminKey: string,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> => ({
  ...extra,
  'x-floway-admin-key': adminKey,
});
