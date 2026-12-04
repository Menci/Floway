import { githubApiOrigin } from './github-host.ts';
import { readCopilotUpstreamState, type CopilotTokenEntry, type CopilotUpstreamState } from './state.ts';
import {
  deleteHeader,
  err,
  ok,
  secret,
  setHeader,
  unwrapSecret,
  type HeaderValue,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  dispatchUpstreamFetch,
  headersFromWebHeaders,
  headersToWireLines,
  isAbortError,
  textProtocolError,
  type Fetcher,
  type FetchInit,
  type HttpHeaderLines,
  type ProtocolError,
  type UpstreamRuntimeRepo,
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
export const CLAUDE_AGENT_USER_AGENT = 'vscode_claude_code/2.1.112 (external, sdk-ts, agent-sdk/0.2.112)';

const TOKEN_MAX_RETRIES = 3;
const TOKEN_MIN_TIMEOUT_MS = 1000;
const TOKEN_BACKOFF_FACTOR = 2;

const textEncoder = new TextEncoder();

// Stable per-process device id, like real VSCode generates once per install.
// Initialized lazily on first use because crypto APIs may be unavailable in
// module-global scope on some runtimes.
let editorDeviceId: string | null = null;
const getEditorDeviceId = (): string => (editorDeviceId ??= crypto.randomUUID());

// Statuses that indicate the GitHub→Copilot token exchange will not improve
// on retry. 403 = the GitHub token is unauthorized for Copilot; 429 = the
// upstream rate-limits the token endpoint, and waiting out the window inside
// our retry budget burns the dial deadline without changing the verdict. The
// HTTP-convention 5xx range falls through to the retry path because the
// selected GitHub API endpoint can return 500/502/503/504 transiently
// (caozhiyuan/copilot-api retries every refresh failure).
const isCopilotTokenFetchTerminalStatus = (status: number): boolean => status === 403 || status === 429;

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

export const isCopilotTokenFetchError = (error: unknown): error is CopilotTokenFetchError => error instanceof CopilotTokenFetchError;

export const copilotTokenFetchProtocolError = (error: CopilotTokenFetchError): ProtocolError => ({
  status: error.status,
  headers: headersFromWebHeaders(error.headers),
  body: textEncoder.encode(error.body),
  source: 'upstream',
});

// Tests use this to drop only the process-local memo between cases — they
// run against a fresh DB per test so the persisted state needs no separate
// reset, and some tests deliberately want the next call to hydrate from
// state_json instead of minting a fresh token.
export function clearInProcessCopilotTokenCache(): void {
  inProcessTokenCache.clear();
}

const abortReasonForSignal = (signal: AbortSignal): unknown =>
  signal.reason !== undefined
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');

const sleepAbortable = (ms: number, signal: AbortSignal | undefined): Promise<void> => {
  if (signal?.aborted) {
    return Promise.reject(abortReasonForSignal(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReasonForSignal(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

const retryCopilotTokenFetch = async <T>(fn: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (signal?.aborted) {
    throw abortReasonForSignal(signal);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (
        isAbortError(error)
        || signal?.aborted
        || (isCopilotTokenFetchError(error) && isCopilotTokenFetchTerminalStatus(error.status))
        || attempt > TOKEN_MAX_RETRIES
      ) {
        throw error;
      }

      const retryDelay = TOKEN_MIN_TIMEOUT_MS * TOKEN_BACKOFF_FACTOR ** (attempt - 1);
      console.warn(`Retry ${attempt}/${TOKEN_MAX_RETRIES} after ${retryDelay}ms: ${error instanceof Error ? error.message : String(error)}`);
      await sleepAbortable(retryDelay, signal);
    }
  }
};

function isTokenValid(token: string | null, expiresAt: number): boolean {
  if (!token) return false;
  const now = Math.floor(Date.now() / 1000);
  return expiresAt > now + 60;
}

const loadValidCachedToken = async (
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
  const state = readCopilotUpstreamState(fresh.state);
  const persisted = state.copilotToken;
  if (persisted && isTokenValid(persisted.token, persisted.expiresAt)) {
    inProcessTokenCache.set(upstreamId, { entry: persisted, cachedAt: now });
    return persisted;
  }
  return null;
};

const persistMintedTokenBestEffort = async (
  upstreamId: string,
  entry: CopilotTokenEntry,
  repo: UpstreamRuntimeRepo,
): Promise<void> => {
  // Best-effort: the caller is about to satisfy a live request with this
  // token, so a storage failure costs the next cold isolate one extra mint
  // rather than the request. Swallowing here also keeps such a failure out
  // of retryCopilotTokenFetch, which would otherwise answer it by minting
  // again.
  try {
    await repo.upstreams.saveState(upstreamId, current => ({
      ...readCopilotUpstreamState(current),
      copilotToken: entry,
    } satisfies CopilotUpstreamState));
  } catch (err) {
    console.warn(`Failed to persist Copilot token for ${upstreamId}:`, err);
  }
};

export async function getCopilotToken(
  upstreamId: string,
  githubHost: string,
  githubToken: string,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  signal: AbortSignal | undefined,
): Promise<CopilotTokenEntry> {
  const cached = await loadValidCachedToken(upstreamId, repo);
  if (cached !== null) return cached;

  // Routed through the upstream's Fetcher so deployments behind a network
  // egress restriction (e.g. GFW) keep refreshing tokens through the same
  // proxy chain that carries the data-plane traffic; without this, a working
  // Copilot proxy would still see periodic auth-refresh failures every
  // ~25 minutes per process.
  return await retryCopilotTokenFetch(async () => {
    const entry = await exchangeCopilotToken(githubHost, githubToken, fetcher, signal);
    inProcessTokenCache.set(upstreamId, { entry, cachedAt: Date.now() });
    await persistMintedTokenBestEffort(upstreamId, entry, repo);
    return entry;
  }, signal);
}

// Pipeline-facing token resolver: keeps cache/DB lookup failures loud while
// converting token-exchange HTTP errors (including 429 + Retry-After and 403)
// and transport/abort failures into failover-eligible ProtocolError outcomes.
export async function resolveCopilotToken(
  auth: CopilotAuth,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  signal: AbortSignal,
): Promise<Result<CopilotTokenEntry, ProtocolError>> {
  const cached = await loadValidCachedToken(auth.id, repo);
  if (cached !== null) return ok(cached);

  try {
    const entry = await retryCopilotTokenFetch(
      () => exchangeCopilotToken(auth.githubHost, auth.githubToken, fetcher, signal),
      signal,
    );
    inProcessTokenCache.set(auth.id, { entry, cachedAt: Date.now() });
    await persistMintedTokenBestEffort(auth.id, entry, repo);
    return ok(entry);
  } catch (error) {
    if (isCopilotTokenFetchError(error)) {
      return err(copilotTokenFetchProtocolError(error));
    }
    const message = error instanceof Error ? error.message : String(error);
    return err(textProtocolError(502, message, 'upstream'));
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
export async function exchangeCopilotToken(githubHost: string, githubToken: string, fetcher: Fetcher, signal?: AbortSignal): Promise<CopilotTokenEntry> {
  const resp = await fetcher(`${githubApiOrigin(githubHost)}/copilot_internal/v2/token`, {
    method: 'GET',
    headers: githubHeaders(githubToken),
    signal,
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new CopilotTokenFetchError(resp.status, text, new Headers(resp.headers));
  }

  const data = (await resp.json()) as {
    token: string;
    expires_at: number;
    refresh_in: number;
    endpoints?: { api?: string };
  };

  const baseUrl = data.endpoints?.api;
  if (typeof baseUrl !== 'string' || baseUrl === '') {
    throw new Error('Copilot token exchange response missing endpoints.api');
  }

  return {
    token: data.token,
    expiresAt: data.expires_at,
    baseUrl,
  };
}

export interface CopilotFetchOptions {
  headers?: HttpHeaderLines | undefined;
  /** Per-request proxy-aware indirection. Used for both the data-plane
   *  request and the selected GitHub host's token exchange so a single
   *  fallback chain covers both paths under restricted egress. */
  fetcher: Fetcher;
  repo: UpstreamRuntimeRepo;
  /** See UpstreamCallOptions.wrapUpstreamCall. Fires on the data-plane
   *  request only, after any token-exchange round trip. */
  wrapUpstreamCall: <T>(dispatch: () => Promise<T>) => Promise<T>;
}

export interface CopilotAuth {
  id: string;
  githubHost: string;
  githubToken: string;
}

// Constructs fresh outbound headers for a Copilot data-plane call.
//
// Provider-attached invocation headers (vision, initiator, anthropic-beta,
// ...) flow through unchanged. Setting overrides last lets workaround stages
// override the static VSCode identification block when needed.
//
// Convention: an empty-string value means "delete this base header" — used by
// Claude Code SDK proxy headers to omit `copilot-integration-id` and by
// `/models` to omit `content-type`.
export const buildCopilotHeaders = (
  token: string,
  contentType: string | null,
  overrides?: readonly (readonly [string, HeaderValue])[],
): HttpHeaders => {
  // x-request-id and x-agent-task-id share a single per-call UUID, mirroring
  // VSCode Copilot Chat's "one id ties the request to its background task" pattern.
  const requestId = crypto.randomUUID();
  let headers: HttpHeaders = [
    ['Authorization', secret(`Bearer ${token}`)],
    ...(contentType !== null ? [['Content-Type', contentType] as [string, string]] : []),
    ['editor-version', EDITOR_VERSION],
    ['editor-plugin-version', EDITOR_PLUGIN_VERSION],
    ['editor-device-id', getEditorDeviceId()],
    ['user-agent', USER_AGENT],
    ['x-github-api-version', COPILOT_API_VERSION],
    ['x-vscode-user-agent-library-version', 'electron-fetch'],
    ['x-request-id', requestId],
    ['x-agent-task-id', requestId],
    ['copilot-integration-id', 'vscode-chat'],
    ['openai-intent', 'conversation-agent'],
    ['x-interaction-type', 'conversation-agent'],
  ];

  if (overrides !== undefined) {
    for (const [name, value] of overrides) {
      if (unwrapSecret(value) === '') headers = deleteHeader(headers, name);
      else headers = setHeader(headers, name, value);
    }
  }
  return headers;
};

export async function copilotAuthedFetch(path: string, init: FetchInit, auth: CopilotAuth, options: CopilotFetchOptions): Promise<Response> {
  const signal = init.signal ?? undefined;
  let ownedInit: FetchInit | undefined = init;
  // The token exchange is the only await before the data-plane dispatch. Keep
  // the body in an explicit owner and replace the generator parameter so the
  // final network wait cannot retain both copies after ownership transfers.
  init = { signal };
  const entry = await getCopilotToken(auth.id, auth.githubHost, auth.githubToken, options.fetcher, options.repo, signal);

  if (ownedInit === undefined) throw new Error('Copilot request ownership missing before dispatch');
  const contentType = ownedInit.body !== undefined && ownedInit.body !== null && !(ownedInit.body instanceof FormData)
    ? 'application/json'
    : null;
  const baseHeaders = buildCopilotHeaders(entry.token, contentType, options.headers);
  const headers = new Headers(ownedInit.headers);
  for (const [name, value] of headersToWireLines(baseHeaders)) {
    headers.set(name, value);
  }
  // Honor empty-string delete sentinels for headers that may also have come in
  // via `ownedInit.headers`.
  if (options.headers) {
    for (const [name, value] of options.headers) {
      if (value === '') headers.delete(name);
    }
  }

  const request = { ...ownedInit, headers };
  ownedInit = undefined;
  // Do not await here: the dispatch owner clears its body synchronously, then
  // this async frame can disappear while the upstream network wait continues.
  // eslint-disable-next-line @typescript-eslint/return-await
  return dispatchUpstreamFetch(options, `${entry.baseUrl}${path}`, request);
}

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
