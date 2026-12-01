import { githubApiOrigin } from './github-host.ts';
import { readCopilotUpstreamState, type CopilotTokenEntry, type CopilotUpstreamState } from './state.ts';
import { headersFromWeb, setHeader, type HttpHeaders } from '@floway-dev/http';
import { secret, type Result } from '@floway-dev/pipeline';
import { isJsonObject, parseJSONWithRawNumbers, type JsonObject } from '@floway-dev/protocols/common';
import type { Fetcher, ProtocolError, UpstreamRuntimeRepo } from '@floway-dev/upstream';

// Version constants pinned to a known-good fingerprint that mirrors what a
// current VSCode Copilot Chat install sends. The Copilot Chat plugin version,
// the VSCode host version, and the Copilot data-plane api version are one
// coordinated set — they ship together in a real editor build and Copilot
// validates the combination, so they move together on every bump. Sourced from
// caozhiyuan/copilot-api@b16e019 (COPILOT_VERSION, USER_AGENT, api version):
//   https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/lib/api-config.ts#L148-L156
// and its VSCode host version fallback:
//   https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/services/get-vscode-version.ts#L1
const COPILOT_VERSION = '0.52.0';
const VSCODE_VERSION = '1.124.2';
const EDITOR_VERSION = `vscode/${VSCODE_VERSION}`;
const EDITOR_PLUGIN_VERSION = `copilot-chat/${COPILOT_VERSION}`;
const USER_AGENT = `GitHubCopilotChat/${COPILOT_VERSION}`;
const COPILOT_API_VERSION = '2026-06-01';
const GITHUB_API_VERSION = '2025-04-01';

// User-agent VSCode Copilot Chat sends on its Claude Code SDK proxy path.
// Bump alongside COPILOT_VERSION when caozhiyuan/copilot-api upgrades it
// upstream.
export const CLAUDE_AGENT_USER_AGENT = 'vscode_claude_code/2.1.112 (external, sdk-ts, agent-sdk/0.2.112)';

// Stable per-process device id, like real VSCode generates once per install.
// Initialized lazily on first use because crypto APIs may be unavailable in
// module-global scope on some runtimes.
let editorDeviceId: string | null = null;
const getEditorDeviceId = (): string => (editorDeviceId ??= crypto.randomUUID());

const MAX_TOKEN_RETRIES = 3;
const INITIAL_RETRY_DELAY_MS = 1000;

// Statuses that indicate the GitHub→Copilot token exchange will not improve
// on retry (e.g. 401/403 unauthorized, 429 rate-limited). 408 and 5xx fall
// through to the retry path because the selected GitHub API endpoint can
// return transient timeouts or server failures.
const isCopilotTokenFetchTerminalStatus = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408;

// Two-level Copilot token cache: in-process (60s) memo keyed by upstream id,
// backed by per-upstream `state_json.copilotToken` for cross-isolate / cold-
// start sharing. The persisted entry survives a worker eviction; the in-
// process memo avoids a DB read on every request inside one isolate.
const IN_PROCESS_TTL_MS = 60_000;
const inProcessTokenCache = new Map<
  string,
  {
    entry: CopilotTokenEntry;
    cachedAt: number;
  }
>();

export class CopilotTokenFetchError extends Error {
  constructor(readonly status: number, readonly body: string, readonly headers: Headers) {
    super(`Copilot token fetch failed: ${status} ${body}`);
    this.name = 'CopilotTokenFetchError';
  }
}

export const isCopilotTokenFetchError = (error: unknown): error is CopilotTokenFetchError =>
  error instanceof CopilotTokenFetchError;

export class CopilotTokenParseError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CopilotTokenParseError';
  }
}

export const isCopilotTokenParseError = (error: unknown): error is CopilotTokenParseError =>
  error instanceof CopilotTokenParseError;

// Tests use this to drop only the process-local memo between cases — they
// run against a fresh repo per test so the persisted state needs no separate
// reset, and some tests deliberately want the next call to hydrate from
// state_json instead of minting a fresh token.
export const clearInProcessCopilotTokenCache = (): void => {
  inProcessTokenCache.clear();
};

export interface CopilotAuthLogger {
  warn(message: string, ...args: unknown[]): void;
}

const sleepWithSignal = (ms: number, signal: AbortSignal | undefined): Promise<void> => {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

const retryCopilotTokenFetch = async <T>(
  fn: () => Promise<T>,
  signal: AbortSignal | undefined,
  log?: CopilotAuthLogger,
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw signal.reason;
    try {
      return await fn();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isCopilotTokenFetchError(error) && isCopilotTokenFetchTerminalStatus(error.status)) {
        throw error;
      }
      if (isCopilotTokenParseError(error)) {
        throw error;
      }
      if (attempt > MAX_TOKEN_RETRIES) {
        throw error;
      }
      const delayMs = INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1);
      const message = error instanceof Error ? error.message : String(error);
      if (log) log.warn(`Copilot token retry ${attempt}/${MAX_TOKEN_RETRIES} after ${delayMs}ms: ${message}`);
      else console.warn(`Retry ${attempt}/${MAX_TOKEN_RETRIES} after ${delayMs}ms: ${message}`);
      await sleepWithSignal(delayMs, signal);
    }
  }
};

const isTokenValid = (token: string | null, expiresAt: number): boolean => {
  if (!token) return false;
  const now = Math.floor(Date.now() / 1000);
  return expiresAt > now + 60;
};

// Pure exchange against /copilot_internal/v2/token — no caching, no
// persistence, no retry. Callers that want those wrap it (getCopilotToken
// adds all three; the control-plane import path calls it once to validate
// the PAT and seed initial state). Method is GET, not POST — POST returns
// 404 from this endpoint (matches VSCode Copilot Chat and caozhiyuan/copilot-
// api). `endpoints.api` is the per-tier data-plane host GitHub routes this
// PAT to — it travels with the token because they share a lifetime
// (vscode-copilot-chat 5863f5a7 domainServiceImpl.ts L55, refreshes on
// every onDidStoreUpdate; all four reference implementations agree).
export const exchangeCopilotToken = async (
  githubHost: string,
  githubToken: string,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<CopilotTokenEntry> => {
  const resp = await fetcher(`${githubApiOrigin(githubHost)}/copilot_internal/v2/token`, {
    method: 'GET',
    headers: githubHeaders(githubToken),
    signal,
  });

  if (!resp.ok) {
    let text = '';
    try {
      text = await resp.text();
    } catch (error) {
      if (signal?.aborted) throw error;
      text = error instanceof Error ? error.message : String(error);
    }
    throw new CopilotTokenFetchError(resp.status, text, new Headers(resp.headers));
  }

  const rawText = await resp.text();

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new CopilotTokenParseError('Copilot token exchange returned invalid JSON', error);
  }

  if (!isJsonObject(parsed)) {
    throw new CopilotTokenParseError('Copilot token exchange response must be a JSON object');
  }
  if (typeof parsed.token !== 'string' || parsed.token === '') {
    throw new CopilotTokenParseError('Copilot token exchange response missing token');
  }
  if (typeof parsed.expires_at !== 'number' || !Number.isFinite(parsed.expires_at)) {
    throw new CopilotTokenParseError('Copilot token exchange response missing expires_at');
  }
  const endpoints = isJsonObject(parsed.endpoints) ? parsed.endpoints : null;
  const baseUrl = endpoints?.api;
  if (typeof baseUrl !== 'string' || baseUrl === '') {
    throw new CopilotTokenParseError('Copilot token exchange response missing endpoints.api');
  }

  return {
    token: parsed.token,
    expiresAt: parsed.expires_at,
    baseUrl,
  };
};

export interface CopilotAuth {
  readonly id: string;
  readonly githubHost: string;
  readonly githubToken: string;
}

export interface GetCopilotTokenOptions {
  readonly signal?: AbortSignal;
  readonly log?: CopilotAuthLogger;
  readonly schedulePersist?: (work: (repo: UpstreamRuntimeRepo) => Promise<void>) => void;
}

const persistCopilotToken = async (
  upstreamId: string,
  entry: CopilotTokenEntry,
  repo: UpstreamRuntimeRepo,
): Promise<void> => {
  await repo.upstreams.saveState(upstreamId, current => ({
    ...readCopilotUpstreamState(current),
    copilotToken: entry,
  } satisfies CopilotUpstreamState));
};

const readCachedOrPersistedToken = async (
  upstreamId: string,
  repo: UpstreamRuntimeRepo,
): Promise<CopilotTokenEntry | null> => {
  const now = Date.now();
  const cached = inProcessTokenCache.get(upstreamId);
  if (cached && isTokenValid(cached.entry.token, cached.entry.expiresAt) && now - cached.cachedAt < IN_PROCESS_TTL_MS) {
    return cached.entry;
  }

  const fresh = await repo.upstreams.getById(upstreamId);
  if (!fresh) throw new Error(`Copilot upstream ${upstreamId} disappeared mid-token-refresh`);
  const persisted = readCopilotUpstreamState(fresh.state).copilotToken;
  if (persisted && isTokenValid(persisted.token, persisted.expiresAt)) {
    inProcessTokenCache.set(upstreamId, { entry: persisted, cachedAt: now });
    return persisted;
  }

  return null;
};

const parseJsonObjectOrText = (text: string): JsonObject | string => {
  if (text.length === 0) return text;
  try {
    const parsed = parseJSONWithRawNumbers(text);
    if (isJsonObject(parsed)) return parsed;
  } catch {
    // Non-JSON token error bodies travel as raw text.
  }
  return text;
};

const copilotTokenErrorToProtocolError = (error: unknown, signal: AbortSignal | undefined): ProtocolError => {
  if (signal?.aborted) {
    const reason = signal.reason;
    const message = reason instanceof Error ? reason.message || reason.name : String(reason);
    return { body: message, source: 'local', status: 502 };
  }
  if (isCopilotTokenFetchError(error)) {
    return {
      body: parseJsonObjectOrText(error.body),
      source: 'local',
      status: error.status,
      headers: headersFromWeb(error.headers),
    };
  }
  return {
    body: error instanceof Error ? error.message : String(error),
    source: 'local',
    status: 502,
  };
};

export const getCopilotToken = async (
  auth: CopilotAuth,
  getFetcher: () => Promise<Fetcher>,
  repo: UpstreamRuntimeRepo,
  options?: GetCopilotTokenOptions,
): Promise<CopilotTokenEntry> => {
  const existing = await readCachedOrPersistedToken(auth.id, repo);
  if (existing !== null) return existing;

  const fetcher = await getFetcher();
  const entry = await retryCopilotTokenFetch(
    () => exchangeCopilotToken(auth.githubHost, auth.githubToken, fetcher, options?.signal),
    options?.signal,
    options?.log,
  );
  inProcessTokenCache.set(auth.id, { entry, cachedAt: Date.now() });

  if (options?.schedulePersist) {
    options.schedulePersist(targetRepo => persistCopilotToken(auth.id, entry, targetRepo));
  } else {
    try {
      await persistCopilotToken(auth.id, entry, repo);
    } catch (err) {
      if (options?.log) options.log.warn(`Failed to persist Copilot token for ${auth.id}:`, err);
      else console.warn(`Failed to persist Copilot token for ${auth.id}:`, err);
    }
  }
  return entry;
};

// Pipeline-facing acquisition: repo reads and fetcher resolution stay outside
// the external boundary catch so internal failures propagate as panics, while
// token exchange network/status/parse failures become local ProtocolErrors.
export const acquireCopilotToken = async (
  auth: CopilotAuth,
  getFetcher: () => Promise<Fetcher>,
  repo: UpstreamRuntimeRepo,
  options?: GetCopilotTokenOptions,
): Promise<Result<CopilotTokenEntry, ProtocolError>> => {
  if (options?.signal?.aborted) {
    return { ok: false, error: copilotTokenErrorToProtocolError(options.signal.reason, options.signal) };
  }

  const existing = await readCachedOrPersistedToken(auth.id, repo);
  if (existing !== null) return { ok: true, value: existing };

  const fetcher = await getFetcher();
  let entry: CopilotTokenEntry;
  try {
    entry = await retryCopilotTokenFetch(
      () => exchangeCopilotToken(auth.githubHost, auth.githubToken, fetcher, options?.signal),
      options?.signal,
      options?.log,
    );
  } catch (error) {
    return { ok: false, error: copilotTokenErrorToProtocolError(error, options?.signal) };
  }

  inProcessTokenCache.set(auth.id, { entry, cachedAt: Date.now() });
  if (options?.schedulePersist) {
    options.schedulePersist(targetRepo => persistCopilotToken(auth.id, entry, targetRepo));
  } else {
    try {
      await persistCopilotToken(auth.id, entry, repo);
    } catch (err) {
      if (options?.log) options.log.warn(`Failed to persist Copilot token for ${auth.id}:`, err);
      else console.warn(`Failed to persist Copilot token for ${auth.id}:`, err);
    }
  }
  return { ok: true, value: entry };
};

export const copilotBaseHeaders = (): HttpHeaders => [
  ['editor-version', EDITOR_VERSION],
  ['editor-plugin-version', EDITOR_PLUGIN_VERSION],
  ['editor-device-id', getEditorDeviceId()],
  ['user-agent', USER_AGENT],
  ['x-github-api-version', COPILOT_API_VERSION],
  ['x-vscode-user-agent-library-version', 'electron-fetch'],
  ['copilot-integration-id', 'vscode-chat'],
  ['openai-intent', 'conversation-agent'],
  ['x-interaction-type', 'conversation-agent'],
];

// x-request-id and x-agent-task-id share a single per-call UUID, mirroring
// VSCode Copilot Chat's "one id ties the request to its background task" pattern.
export const attachCopilotAuthHeaders = (
  headers: HttpHeaders,
  token: string,
  contentType?: string,
): HttpHeaders => {
  const requestId = crypto.randomUUID();
  let next = setHeader(headers, 'Authorization', secret(`Bearer ${token}`));
  if (contentType !== undefined) {
    next = setHeader(next, 'Content-Type', contentType);
  }
  next = setHeader(next, 'x-request-id', requestId);
  next = setHeader(next, 'x-agent-task-id', requestId);
  return next;
};

// Headers for management-plane calls on the selected GitHub API origin — token
// exchange and /copilot_internal/user.
// VSCode Copilot Chat (and caozhiyuan/copilot-api) deliberately omit editor-*
// here: those headers belong on the copilot data plane, not on the GitHub
// management plane. x-github-api-version uses GitHub's REST date, distinct
// from the Copilot data-plane version above.
export const githubHeaders = (githubToken: string): Record<string, string> => ({
  authorization: `token ${githubToken}`,
  accept: 'application/json',
  'user-agent': USER_AGENT,
  'x-github-api-version': GITHUB_API_VERSION,
  'x-vscode-user-agent-library-version': 'electron-fetch',
});
