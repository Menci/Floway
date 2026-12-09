import { parseCopilotUpstreamConfig } from './config.ts';
import { githubApiOrigin } from './github-host.ts';
import { readCopilotUpstreamState, type CopilotTokenEntry, type CopilotUpstreamState } from './state.ts';
import {
  HTTP_TRANSPORT_FAILURE,
  isAbortError,
  isFailoverTransportError,
  signalAbortReason,
  type Fetcher,
} from '@floway-dev/http';
import {
  err,
  headersFromWebHeaders,
  headersToPlainEntries,
  ok,
  secret,
  setHeader,
  type HttpHeaders,
  type Logger,
  type Result,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import {
  abortedHttpTransportFailure,
  abortedOperationError,
  formatBufferedBodySnippet,
  parseBufferedHttpBody,
  type HttpResponseHead,
  type OperationErrorResponse,
  type UpstreamRuntimeRepo,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Version constants pinned to a known-good fingerprint that mirrors what a
// current VSCode Copilot Chat install sends. The Copilot Chat plugin version,
// the VSCode host version, and the Copilot data-plane api version are one
// coordinated set — they ship together in a real editor build and Copilot
// validates the combination, so they move together on every bump. We track a
// maintained reference implementation rather than fetching these at startup: a
// server-side gateway gains no realism from chasing the latest editor release,
// and a boot-time HTTP dependency is a needless failure mode. Sourced from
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
// https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-messages.ts#L110-L116
export const CLAUDE_AGENT_USER_AGENT = 'vscode_claude_code/2.1.112 (external, sdk-ts, agent-sdk/0.2.112)';

const TOKEN_MAX_RETRIES = 3;
const TOKEN_MIN_TIMEOUT_MS = 1000;
const TOKEN_BACKOFF_FACTOR = 2;

// Stable per-process device id, like real VSCode generates once per install.
// Initialized lazily on first use because crypto APIs may be unavailable in
// module-global scope on some runtimes.
let editorDeviceId: string | null = null;
const getEditorDeviceId = (): string => (editorDeviceId ??= crypto.randomUUID());

// Only 5xx responses from `/copilot_internal/v2/token` are transient; all 4xx
// responses (400, 401, 403, 404, 429, ...) represent terminal auth/quota/client
// verdicts that will not improve within our retry budget.
const isRetryableTokenFetchStatus = (status: number): boolean => status >= 500 && status < 600;

// Two-level Copilot token cache: in-process (60s) memo fenced by
// `(upstreamId, version)`, backed by per-upstream `state_json.copilotToken` for
// cross-isolate / cold-start sharing. Fencing on `version` drops stale tokens
// immediately when an operator edits the upstream config (e.g. rotates PAT or
// switches host), while state-only CAS writes keep the version unchanged.
const IN_PROCESS_TTL_MS = 60_000;
const inProcessTokenCache = new Map<
  string,
  {
    readonly version: number;
    readonly entry: CopilotTokenEntry;
    readonly cachedAt: number;
  }
>();

export class CopilotTokenFetchError extends Error {
  readonly status: number;
  readonly bodyText: string;
  readonly dialStartedAt?: number;

  constructor(
    readonly head: HttpResponseHead,
    readonly body: BufferedHttpBody,
    dialStartedAt?: number,
  ) {
    const bodyText = formatBufferedBodySnippet(body);
    super(`Copilot token fetch failed: ${head.status} ${bodyText}`);
    this.name = 'CopilotTokenFetchError';
    this.status = head.status;
    this.bodyText = bodyText;
    if (dialStartedAt !== undefined) {
      this.dialStartedAt = dialStartedAt;
    }
  }
}

export class CopilotTokenResponseError extends Error {
  override readonly name = 'CopilotTokenResponseError';
}

export const isCopilotTokenFetchError = (error: unknown): error is CopilotTokenFetchError =>
  error instanceof CopilotTokenFetchError;

// Tests use this to drop only the process-local memo between cases — they
// run against a fresh DB per test so the persisted state needs no separate
// reset, and some tests deliberately want the next call to hydrate from
// state_json instead of minting a fresh token.
export function clearInProcessCopilotTokenCache(): void {
  inProcessTokenCache.clear();
}

const sleepAbortable = (ms: number, signal: AbortSignal | undefined): Promise<void> => {
  if (signal?.aborted) {
    return Promise.reject(signalAbortReason(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signalAbortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

const isNonRetryableTransportConfigError = (error: unknown): boolean =>
  error instanceof Error && HTTP_TRANSPORT_FAILURE in error && !isFailoverTransportError(error);

const retryCopilotTokenFetch = async <T>(
  fn: () => Promise<T>,
  signal: AbortSignal | undefined,
  log?: Logger,
): Promise<T> => {
  if (signal?.aborted) {
    throw signalAbortReason(signal);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (
        isAbortError(error)
        || signal?.aborted
        || (isCopilotTokenFetchError(error) && !isRetryableTokenFetchStatus(error.head.status))
        || error instanceof CopilotTokenResponseError
        || isNonRetryableTransportConfigError(error)
        || attempt > TOKEN_MAX_RETRIES
      ) {
        throw signal?.aborted ? signalAbortReason(signal) : error;
      }

      const retryDelay = TOKEN_MIN_TIMEOUT_MS * TOKEN_BACKOFF_FACTOR ** (attempt - 1);
      const message = `Retry ${attempt}/${TOKEN_MAX_RETRIES} after ${retryDelay}ms: ${error instanceof Error ? error.message : String(error)}`;
      if (log !== undefined) {
        log.warn(message);
      } else {
        console.warn(message);
      }
      await sleepAbortable(retryDelay, signal);
    }
  }
};

function isTokenValid(token: string | null, expiresAt: number): boolean {
  if (!token) return false;
  const now = Math.floor(Date.now() / 1000);
  return expiresAt > now + 60;
}

export interface CopilotAuth {
  readonly id: string;
  readonly version: number;
  readonly githubHost: string;
  readonly githubToken: string;
}

export const parseCopilotSnapshotAuth = (upstream: UpstreamSnapshot): CopilotAuth => {
  if (upstream.kind !== 'copilot') {
    throw new Error(`Expected copilot upstream record, got ${upstream.kind}`);
  }
  const config = parseCopilotUpstreamConfig(
    upstream.config,
    (field, expected) => new Error(`Malformed copilot upstream config: ${field} must be ${expected}`),
  );
  return {
    id: upstream.id,
    version: upstream.version,
    githubHost: config.githubHost,
    githubToken: config.githubToken,
  };
};

const loadValidCachedToken = async (
  upstreamId: string,
  version: number,
  repo: UpstreamRuntimeRepo,
): Promise<CopilotTokenEntry | null> => {
  const now = Date.now();
  const cached = inProcessTokenCache.get(upstreamId);
  if (
    cached?.version === version
    && isTokenValid(cached.entry.token, cached.entry.expiresAt)
    && now - cached.cachedAt < IN_PROCESS_TTL_MS
  ) {
    return cached.entry;
  }

  const fresh = await repo.upstreams.getById(upstreamId);
  if (!fresh) throw new Error(`Copilot upstream ${upstreamId} disappeared mid-token-refresh`);
  if (fresh.version !== version) return null;
  const state = readCopilotUpstreamState(fresh.state);
  const persisted = state.copilotToken;
  if (persisted && isTokenValid(persisted.token, persisted.expiresAt)) {
    inProcessTokenCache.set(upstreamId, { version, entry: persisted, cachedAt: now });
    return persisted;
  }
  return null;
};

const persistMintedTokenBestEffort = async (
  upstreamId: string,
  version: number,
  entry: CopilotTokenEntry,
  repo: UpstreamRuntimeRepo,
  log?: Logger,
): Promise<void> => {
  // Best-effort: the caller is about to satisfy a live request with this
  // token, so a storage failure costs the next cold isolate one extra mint
  // rather than the request. Swallowing here also keeps such a failure out
  // of retryCopilotTokenFetch, which would otherwise answer it by minting
  // again.
  try {
    await repo.upstreams.saveState(upstreamId, (current, currentVersion) => {
      if (currentVersion !== version) return current;
      return {
        ...readCopilotUpstreamState(current),
        copilotToken: entry,
      } satisfies CopilotUpstreamState;
    });
  } catch (error) {
    if (log !== undefined) {
      log.warn(`Failed to persist Copilot token for ${upstreamId}`, { error });
    } else {
      console.warn(`Failed to persist Copilot token for ${upstreamId}:`, error);
    }
  }
};

export async function getCopilotToken(
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  signal: AbortSignal | undefined,
  log?: Logger,
): Promise<CopilotTokenEntry> {
  const trimmedToken = auth.githubToken.trim();
  if (trimmedToken === '') {
    throw new Error('Copilot githubToken must be a non-empty string');
  }

  const cached = await loadValidCachedToken(auth.id, auth.version, repo);
  if (cached !== null) return cached;

  // Routed through the upstream's raw Fetcher so deployments behind a network
  // egress restriction (e.g. GFW) keep refreshing tokens through the same
  // proxy chain that carries data-plane traffic, while keeping minted Bearer
  // token bodies out of request dumps.
  const entry = await retryCopilotTokenFetch(
    () => exchangeCopilotToken(auth.githubHost, trimmedToken, fetcher, signal),
    signal,
    log,
  );
  inProcessTokenCache.set(auth.id, { version: auth.version, entry, cachedAt: Date.now() });
  await persistMintedTokenBestEffort(auth.id, auth.version, entry, repo, log);
  return entry;
}

// Pipeline-facing token resolver: keeps cache/DB/contract failures loud while
// converting caller aborts, token-exchange HTTP errors (including 401/403/429
// + Retry-After), and failover-eligible transport failures into
// OperationErrorResponse values.
export async function resolveCopilotToken(
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  signal: AbortSignal,
  log?: Logger,
): Promise<Result<CopilotTokenEntry, OperationErrorResponse<never>>> {
  if (signal.aborted) {
    return err({
      'outbound.http.head': err(abortedHttpTransportFailure(signal)),
      response: err(abortedOperationError(signal)),
    });
  }

  let dialStartedAt: number | undefined;
  const trackedFetcher: Fetcher = (url, init) => {
    dialStartedAt = performance.now();
    return fetcher(url, init);
  };

  try {
    return ok(await getCopilotToken(auth, trackedFetcher, repo, signal, log));
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      return err({
        'outbound.http.head': err(abortedHttpTransportFailure(signal, error)),
        ...(dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': dialStartedAt }),
        response: err(abortedOperationError(signal, error)),
      });
    }
    if (isCopilotTokenFetchError(error)) {
      return err({
        'outbound.http.head': ok(error.head),
        ...(error.dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': error.dialStartedAt }),
        response: err({ kind: 'raw', body: error.body }),
      });
    }
    if (isFailoverTransportError(error)) {
      return err({
        'outbound.http.head': err({ kind: 'transport', error }),
        ...(dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': dialStartedAt }),
        response: err({ kind: 'transport', error }),
      });
    }
    throw error;
  }
}

// Pure exchange against /copilot_internal/v2/token — no caching, no
// persistence, no retry. Callers that want those wrap it (getCopilotToken
// adds all three; the control-plane import path calls it once to validate
// the PAT and seed initial state). Method is GET, not POST — POST returns
// 404 from this endpoint (matches VSCode Copilot Chat and caozhiyuan/copilot-
// api). `endpoints.api` is the per-tier data-plane host GitHub routes this
// PAT to — it travels with the token because they share a lifetime
// (vscode-copilot-chat 5863f5a7 domainServiceImpl.ts L55, refreshes on
// every onDidStoreUpdate; all four reference implementations agree).
export async function exchangeCopilotToken(
  githubHost: string,
  githubToken: string,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<CopilotTokenEntry> {
  const trimmedToken = githubToken.trim();
  if (trimmedToken === '') {
    throw new Error('Copilot githubToken must be a non-empty string');
  }

  const dialStartedAt = performance.now();
  const resp = await fetcher(`${githubApiOrigin(githubHost)}/copilot_internal/v2/token`, {
    method: 'GET',
    headers: githubHeaders(trimmedToken),
    signal,
  });

  if (!resp.ok) {
    const bytes = new Uint8Array(await resp.arrayBuffer());
    throw new CopilotTokenFetchError(
      { status: resp.status, headers: headersFromWebHeaders(resp.headers) },
      parseBufferedHttpBody(bytes, resp.headers.get('content-type')),
      dialStartedAt,
    );
  }

  let data: unknown;
  try {
    data = await resp.json();
  } catch (cause) {
    throw new CopilotTokenResponseError('Copilot token exchange returned invalid JSON', { cause });
  }

  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new CopilotTokenResponseError('Copilot token exchange response must be a JSON object');
  }

  const record = data as Record<string, unknown>;
  const token = record.token;
  if (typeof token !== 'string' || token.trim() === '') {
    throw new CopilotTokenResponseError('Copilot token exchange response missing token');
  }

  const expiresAt = record.expires_at;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new CopilotTokenResponseError('Copilot token exchange response missing finite expires_at');
  }

  const endpoints = record.endpoints;
  const baseUrl = typeof endpoints === 'object' && endpoints !== null && !Array.isArray(endpoints)
    ? (endpoints as Record<string, unknown>).api
    : undefined;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new CopilotTokenResponseError('Copilot token exchange response missing endpoints.api');
  }

  return { token, expiresAt, baseUrl };
}

export type CopilotWireIdentity = 'vscode-chat' | 'claude-code-proxy' | 'model-access';

export interface CopilotHeaderOptions {
  readonly identity?: CopilotWireIdentity;
  readonly interactionType?: string;
  readonly extraHeaders?: HttpHeaders;
}

const buildCopilotIdentityHeaders = (options: CopilotHeaderOptions = {}): HttpHeaders => {
  const identity = options.identity ?? 'vscode-chat';
  // x-request-id and x-agent-task-id share a single per-call UUID, mirroring
  // VSCode Copilot Chat's "one id ties the request to its background task" pattern.
  const requestId = crypto.randomUUID();
  const isClaudeCodeProxy = identity === 'claude-code-proxy';
  const isModelAccess = identity === 'model-access';

  let headers: HttpHeaders = [
    ['editor-version', EDITOR_VERSION],
    ['editor-plugin-version', EDITOR_PLUGIN_VERSION],
    ['editor-device-id', getEditorDeviceId()],
    ['user-agent', isClaudeCodeProxy ? CLAUDE_AGENT_USER_AGENT : USER_AGENT],
    ['x-github-api-version', COPILOT_API_VERSION],
    ['x-vscode-user-agent-library-version', 'electron-fetch'],
    ['x-request-id', requestId],
    ['x-agent-task-id', requestId],
    // VSCode Copilot Chat omits `copilot-integration-id` on its Claude Code SDK
    // proxy path; build the exact header set directly per identity.
    ...(isClaudeCodeProxy ? [] : [['copilot-integration-id', 'vscode-chat'] as const]),
    ['openai-intent', isClaudeCodeProxy ? 'messages-proxy' : isModelAccess ? 'model-access' : 'conversation-agent'],
    [
      'x-interaction-type',
      isClaudeCodeProxy
        ? 'messages-proxy'
        : isModelAccess
          ? 'model-access'
          : (options.interactionType ?? 'conversation-agent'),
    ],
  ];

  if (options.extraHeaders !== undefined) {
    for (const [name, value] of options.extraHeaders) {
      headers = setHeader(headers, name, value);
    }
  }
  return headers;
};

export const buildCopilotHeaders = (
  token: string,
  options?: CopilotHeaderOptions,
): HttpHeaders => [
  ['Authorization', secret(`Bearer ${token}`)],
  ...buildCopilotIdentityHeaders(options),
];

export const buildCopilotModelAccessHeaders = (token: string): [string, string][] => [
  ['Authorization', `Bearer ${token}`],
  ...headersToPlainEntries(buildCopilotIdentityHeaders({ identity: 'model-access' })),
];

// Headers for management-plane calls on the selected GitHub API origin — token
// exchange and /copilot_internal/user.
// VSCode Copilot Chat (and caozhiyuan/copilot-api) deliberately omit editor-*
// here: those headers belong on the copilot data plane, not on the GitHub
// management plane. x-github-api-version uses GitHub's REST date, distinct
// from the Copilot data-plane version above.
export function githubHeaders(githubToken: string): Record<string, string> {
  return {
    authorization: `token ${githubToken}`,
    accept: 'application/json',
    'user-agent': USER_AGENT,
    'x-github-api-version': GITHUB_API_VERSION,
    'x-vscode-user-agent-library-version': 'electron-fetch',
  };
}
