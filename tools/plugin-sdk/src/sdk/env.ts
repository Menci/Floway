import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

export interface FlowayAdminConfig {
  readonly url: string;
  readonly adminKey: string;
}

export interface LoadFlowayUrlOptions {
  readonly cwd?: string;
  readonly url?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LoadFlowayAdminOptions extends LoadFlowayUrlOptions {
  readonly adminKey?: string;
}

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

const readDotEnv = (cwd: string): Readonly<Record<string, string | undefined>> => {
  const envPath = resolve(cwd, '.env');
  return existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
};

const normalizeBaseUrl = (raw: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid FLOWAY_URL "${raw}". Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid FLOWAY_URL "${raw}". Protocol must be http: or https:.`);
  }
  return raw.replace(/\/+$/, '');
};

export const loadFlowayUrl = (options: LoadFlowayUrlOptions = {}): string => {
  const cwd = resolve(options.cwd ?? process.cwd());
  const dotEnv = readDotEnv(cwd);
  const envSource = options.env ?? process.env;
  const rawUrl = nonEmpty(options.url) ?? nonEmpty(envSource.FLOWAY_URL) ?? nonEmpty(dotEnv.FLOWAY_URL);
  if (rawUrl === undefined) {
    throw new Error(
      'Missing FLOWAY_URL. Set FLOWAY_URL in .env (see .env.example) or pass --url <url>.',
    );
  }
  return normalizeBaseUrl(rawUrl);
};

export const loadFlowayAdminConfig = (options: LoadFlowayAdminOptions = {}): FlowayAdminConfig => {
  const cwd = resolve(options.cwd ?? process.cwd());
  const dotEnv = readDotEnv(cwd);
  const envSource = options.env ?? process.env;

  const rawUrl = nonEmpty(options.url) ?? nonEmpty(envSource.FLOWAY_URL) ?? nonEmpty(dotEnv.FLOWAY_URL);
  if (rawUrl === undefined) {
    throw new Error(
      'Missing FLOWAY_URL. Set FLOWAY_URL in .env (see .env.example) or pass --url <url>.',
    );
  }

  const adminKey = nonEmpty(options.adminKey)
    ?? nonEmpty(envSource.FLOWAY_ADMIN_KEY)
    ?? nonEmpty(dotEnv.FLOWAY_ADMIN_KEY);
  if (adminKey === undefined) {
    throw new Error(
      'Missing FLOWAY_ADMIN_KEY. Set FLOWAY_ADMIN_KEY in .env (see .env.example) or pass --admin-key <key>.',
    );
  }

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

export const extractHttpErrorMessage = (
  status: number,
  parsed: unknown,
  rawText: string,
): string => {
  if (typeof parsed === 'object' && parsed !== null) {
    const message = (parsed as { error?: unknown }).error;
    if (typeof message === 'string' && message.trim().length > 0) {
      return message.trim();
    }
  }
  const trimmed = rawText.trim();
  return trimmed.length > 0 ? trimmed : `HTTP ${status}`;
};

export const readHttpErrorMessage = async (
  response: Response,
  prefix?: string,
): Promise<string> => {
  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }
  const detail = extractHttpErrorMessage(response.status, parsed, rawText);
  if (prefix === undefined) return detail;
  return detail === `HTTP ${response.status}`
    ? `${prefix} (HTTP ${response.status})`
    : `${prefix} (HTTP ${response.status}): ${detail}`;
};
