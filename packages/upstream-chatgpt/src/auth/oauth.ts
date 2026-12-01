import { isObject } from './guards.ts';
import {
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_CLIENT_ID,
  CHATGPT_OAUTH_SCOPE,
  CHATGPT_OAUTH_TOKEN_URL,
  CHATGPT_OAUTH_USER_AGENT,
  CHATGPT_ORIGINATOR,
  CHATGPT_REDIRECT_URI,
} from '../constants.ts';
import { sendHttpRequest, type HttpResponseSource, type HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import type { Fetcher } from '@floway-dev/upstream';

const OAUTH_TOKEN_BODY_BYTES = 1024 * 1024;

// What /token actually guarantees. A refresh response has been observed to
// omit `id_token`, so the field is optional here and each caller states
// whether its own path needs one.
export interface ChatGPTOAuthRefreshTokens {
  access_token: string;
  refresh_token: string;
  // Lifetime in seconds, relative to the server's clock at issue time.
  expires_in: number;
  // Present only when the upstream supplies it. Refresh re-mints the bearer
  // only — identity was settled at import — but the id_token does carry the
  // account's latest plan, which refresh-side plan observation reads.
  id_token?: string;
}

export interface ChatGPTOAuthTokens extends ChatGPTOAuthRefreshTokens {
  id_token: string;
}

// OAuth `expires_in` is a lifetime in seconds measured from issue; callers
// store an absolute unix-ms expiry, so convert it anchored at the current
// wall clock. The gap between that anchor and the server's issue time sits
// inside the refresh window the access-token module already tolerates.
export const chatgptTokenExpiresAt = (expiresInSeconds: number): number => Date.now() + expiresInSeconds * 1000;

export const buildChatGPTAuthorizeUrl = (input: { state: string; codeChallenge: string }): string => {
  const url = new URL(CHATGPT_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', CHATGPT_CLIENT_ID);
  url.searchParams.set('redirect_uri', CHATGPT_REDIRECT_URI);
  url.searchParams.set('scope', CHATGPT_OAUTH_SCOPE);
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('id_token_add_organizations', 'true');
  url.searchParams.set('codex_cli_simplified_flow', 'true');
  url.searchParams.set('originator', CHATGPT_ORIGINATOR);
  return url.toString();
};

// Terminal error: refresh_token is dead, operator must re-import. Distinct
// from generic OAuth 4xx so callers can react to session-termination
// separately from a transient upstream message. `code` carries the raw OAuth
// `error` value (`invalid_grant`, `app_session_terminated`, etc.) so the
// refresh-race recovery in the access-token module can single out
// `invalid_grant` — the only terminal code that might mean "a sibling
// worker just rotated the refresh token, and our copy is stale" — from
// codes that signal genuine credential death under any race scenario.
export class ChatGPTOAuthSessionTerminatedError extends Error {
  readonly code: string;
  readonly upstreamMessage: string;
  constructor(args: { code: string; message: string }) {
    super(`ChatGPT OAuth session terminated: ${args.message}`);
    this.name = 'ChatGPTOAuthSessionTerminatedError';
    this.code = args.code;
    this.upstreamMessage = args.message;
  }
}

// Transport or cancellation failure while talking to auth.openai.com.
export class ChatGPTOAuthRequestError extends Error {
  readonly httpError: HttpStreamError;
  constructor(httpError: HttpStreamError) {
    const message = httpError.kind === 'abort'
      ? 'ChatGPT OAuth /token request cancelled'
      : `ChatGPT OAuth /token transport failure: ${httpError.cause instanceof Error ? httpError.cause.message : String(httpError.cause)}`;
    super(message, { cause: httpError.cause });
    this.name = 'ChatGPTOAuthRequestError';
    this.httpError = httpError;
  }
}

// Non-terminal OAuth HTTP error or non-JSON/malformed /oauth/token response.
// Surfaced as an upstream ProtocolError on the data plane so failover can try
// another candidate without panicking.
export class ChatGPTOAuthTransientError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'ChatGPTOAuthTransientError';
    this.status = status;
  }
}

// Terminal codes accepted on the authorization-code exchange. This is OUR
// classification (codex-rs/login/src/server.rs does not split errors into
// terminal vs recoverable on this path), but `app_session_terminated`
// observably means the upstream account is gone — there is nothing the
// operator can do besides re-import after fixing the underlying account.
// `invalid_grant` on exchange typically means the operator pasted a stale
// or wrong callback URL, which is recoverable by restarting the PKCE flow
// rather than re-importing, so it stays out of this set.
const EXCHANGE_TERMINAL_OAUTH_CODES: ReadonlySet<string> = new Set([
  'app_session_terminated',
]);

// Terminal codes on the refresh path: every one of these signals a dead
// refresh_token that only operator re-import recovers. Aligned with
// sub2api's `isNonRetryableRefreshError`
// (backend/internal/service/token_refresh_service.go:429-451), which shares
// the same list across OpenAI/Claude/Gemini OAuth — Codex is OpenAI OAuth,
// so the set carries over verbatim. `invalid_grant` is included even though
// the refresh-race recovery in access-token.ts may re-classify it
// when a sibling rotation is detected; from the OAuth wire's perspective
// it is still a terminal signal.
const REFRESH_TERMINAL_OAUTH_CODES: ReadonlySet<string> = new Set([
  'app_session_terminated',
  'invalid_grant',
  'invalid_refresh_token',
  'invalid_client',
  'unauthorized_client',
  'access_denied',
]);

const readTokenBody = async (
  source: HttpResponseSource['body'],
): Promise<Result<string, HttpStreamError>> => {
  if (source === null) return { ok: true, value: '' };
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const chunk of source) {
      if (!chunk.ok) return chunk;
      const size = chunk.value.byteLength;
      if (size > OAUTH_TOKEN_BODY_BYTES - length) {
        throw new RangeError(`ChatGPT OAuth /token response exceeds ${OAUTH_TOKEN_BODY_BYTES} bytes`);
      }
      if (size === 0) continue;
      chunks.push(chunk.value);
      length += size;
    }
  } finally {
    await source.return();
  }
  if (chunks.length === 0) return { ok: true, value: '' };
  if (chunks.length === 1) return { ok: true, value: new TextDecoder().decode(chunks[0]) };
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: new TextDecoder().decode(bytes) };
};

const chatgptTokenRequest = async (
  body: URLSearchParams,
  terminalCodes: ReadonlySet<string>,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<ChatGPTOAuthRefreshTokens> => {
  const sent = await sendHttpRequest(fetcher, {
    url: CHATGPT_OAUTH_TOKEN_URL,
    method: 'POST',
    headers: [
      ['content-type', 'application/x-www-form-urlencoded'],
      ['user-agent', CHATGPT_OAUTH_USER_AGENT],
      ['accept', 'application/json'],
    ],
    body: new TextEncoder().encode(body.toString()),
  }, signal ?? new AbortController().signal);
  if (!sent.ok) throw new ChatGPTOAuthRequestError(sent.error);

  const { status, body: source } = sent.value;
  const rawBody = await readTokenBody(source);
  if (!rawBody.ok) throw new ChatGPTOAuthRequestError(rawBody.error);
  const rawText = rawBody.value;

  let parsed: unknown;
  let validJson = true;
  try {
    parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    validJson = false;
    parsed = null;
  }

  const root = isObject(parsed) ? parsed : null;

  if (status < 200 || status >= 300) {
    let code: string | null = null;
    let message: string | null = null;
    if (typeof root?.error === 'string') {
      code = root.error;
      message = code;
    } else if (root && isObject(root.error)) {
      if (typeof root.error.code === 'string') code = root.error.code;
      if (typeof root.error.message === 'string') message = root.error.message;
    }
    // Some OpenAI errors put the human-readable text under top-level `.detail`.
    if (message === null && typeof root?.detail === 'string') message = root.detail;
    message ??= rawText.slice(0, 256);
    if (code && terminalCodes.has(code)) {
      throw new ChatGPTOAuthSessionTerminatedError({ code, message });
    }
    throw new ChatGPTOAuthTransientError(`ChatGPT OAuth /token returned ${status}: ${message}`, status);
  }

  if (!validJson) {
    throw new ChatGPTOAuthTransientError(`ChatGPT OAuth /token returned non-JSON response (${status}): ${rawText.slice(0, 256)}`, status);
  }
  if (root === null) throw new ChatGPTOAuthTransientError('ChatGPT OAuth /token response is not an object', status);
  const accessToken = root.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new ChatGPTOAuthTransientError('ChatGPT OAuth /token response missing access_token', status);
  }
  const refreshToken = root.refresh_token;
  if (typeof refreshToken !== 'string' || refreshToken === '') {
    throw new ChatGPTOAuthTransientError('ChatGPT OAuth /token response missing refresh_token', status);
  }
  const expiresIn = root.expires_in;
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn)) {
    throw new ChatGPTOAuthTransientError('ChatGPT OAuth /token response missing expires_in', status);
  }
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    ...(typeof root.id_token === 'string' && root.id_token !== '' ? { id_token: root.id_token } : {}),
    expires_in: expiresIn,
  };
};

// PKCE exchange runs before the upstream record exists, so there is no
// persisted proxy chain to read here — the caller must supply the fetcher
// explicitly. Making `fetcher` required (rather than defaulting to direct
// egress) keeps every call site honest: callers that want direct egress
// pass `directFetcher` themselves, and the import path can't accidentally
// bypass an operator-configured proxy.
export const exchangeChatGPTAuthorizationCode = async (opts: {
  code: string;
  codeVerifier: string;
  fetcher: Fetcher;
  signal?: AbortSignal | undefined;
}): Promise<ChatGPTOAuthTokens> => {
  // auth.openai.com rejects exchanges that include a `state` parameter with
  // 400 unknown_parameter (live-probed). The upstream Codex CLI's
  // `exchange_code_for_tokens` in codex-rs/login/src/server.rs deliberately
  // omits it — we mirror that.
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CHATGPT_CLIENT_ID,
    code: opts.code,
    redirect_uri: CHATGPT_REDIRECT_URI,
    code_verifier: opts.codeVerifier,
  });
  const tokens = await chatgptTokenRequest(body, EXCHANGE_TERMINAL_OAUTH_CODES, opts.fetcher, opts.signal);
  // The authorization-code grant is the one path that must return an
  // id_token: it is a fresh consent, and the identity claims it carries are
  // the only ones this flow ever gets to see.
  if (tokens.id_token === undefined) {
    throw new Error('ChatGPT OAuth /token response missing id_token');
  }
  return { ...tokens, id_token: tokens.id_token };
};

// `fetcher` is required because the refresh has an associated upstream
// and must flow through that upstream's proxy-aware fallback chain rather
// than direct egress.
export const refreshChatGPTAccessToken = async (
  refreshToken: string,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<ChatGPTOAuthRefreshTokens> => {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: CHATGPT_CLIENT_ID,
    scope: CHATGPT_OAUTH_SCOPE,
  });
  // OAuth `invalid_grant` on the refresh path is ambiguous on its own — it
  // can mean a genuinely revoked/expired refresh_token, *or* that a sibling
  // worker raced us, won the rotation, and our copy is now stale. The
  // access-token module's `recoverFromRefreshRace` distinguishes by re-reading
  // upstream state; the other codes here always mean credential death.
  const tokens = await chatgptTokenRequest(body, REFRESH_TERMINAL_OAUTH_CODES, fetcher, signal);
  // A refresh only re-mints the bearer. Whatever identity the account has was
  // settled at import, so the id_token here (when present) is used for the
  // account's latest plan observation, never to re-litigate identity.
  return tokens;
};
