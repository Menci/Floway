import {
  CLAUDE_CODE_AUTHORIZE_URL,
  CLAUDE_CODE_CLIENT_ID,
  CLAUDE_CODE_OAUTH_SCOPE,
  CLAUDE_CODE_OAUTH_SETUP_TOKEN_SCOPE,
  CLAUDE_CODE_OAUTH_TOKEN_URL,
  CLAUDE_CODE_OAUTH_USER_AGENT,
  CLAUDE_CODE_REDIRECT_URI,
  CLAUDE_CODE_SETUP_TOKEN_EXPIRES_IN_SECONDS,
} from '../constants.ts';
import { sendHttpRequest, type HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import { isRecord, type Fetcher } from '@floway-dev/upstream';

const MAX_OAUTH_RESPONSE_BODY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Discriminates the two PKCE flows. `oauth` is the full Claude Code CLI
// sign-in: three-scope grant that mints a short-lived access token + rotating
// refresh token. `setup-token` is the inference-only long-lived bearer that
// Anthropic's "Create a Long-Lived Token" UI issues; no refresh_token, ~1
// year validity, cannot mint API keys. Both share authorize host, client_id,
// redirect_uri, and exchange endpoint — only the scope on the authorize URL
// and the optional `expires_in` on the exchange body differ.
export type ClaudeCodeOAuthFlowKind = 'oauth' | 'setup-token';

export interface ClaudeCodeOAuthTokenResponse {
  access_token: string;
  expires_in: number;
  // Absent on setup-token exchanges (the long-lived bearer has no rotation
  // counterpart). Always present on the full OAuth flow and on every
  // refresh-token round-trip.
  refresh_token?: string;
  scope: string;
}

// Terminal error: refresh_token is dead, operator must re-import. Distinct
// from generic OAuth 4xx so callers can react to session-termination
// separately from a transient upstream message. `code` carries the raw OAuth
// `error` value (`invalid_grant`, `app_session_terminated`, etc.) so the
// refresh-race recovery in the access-token module can single out
// `invalid_grant` — which is the only terminal code that might actually mean
// "a sibling worker just rotated the refresh token, and our copy is stale" —
// from codes that signal genuine credential death under any race scenario.
export class ClaudeCodeOAuthSessionTerminatedError extends Error {
  readonly code: string;
  readonly upstreamMessage: string;
  constructor(args: { code: string; message: string }) {
    super(`Claude Code OAuth session terminated: ${args.message}`);
    this.name = 'ClaudeCodeOAuthSessionTerminatedError';
    this.code = args.code;
    this.upstreamMessage = args.message;
  }
}

export type ClaudeCodeOAuthRefreshErrorKind = 'abort' | 'transport' | 'http' | 'invalid_response';

export class ClaudeCodeOAuthRefreshError extends Error {
  readonly kind: ClaudeCodeOAuthRefreshErrorKind;
  readonly status: number | null;
  constructor(args: {
    kind: ClaudeCodeOAuthRefreshErrorKind;
    message: string;
    status?: number | null;
    cause?: unknown;
  }) {
    super(args.message, args.cause === undefined ? undefined : { cause: args.cause });
    this.name = 'ClaudeCodeOAuthRefreshError';
    this.kind = args.kind;
    this.status = args.status ?? null;
  }
}

// Terminal-code sets are split by grant type. The refresh-side codes match
// sub2api's `isNonRetryableRefreshError` — all signal a dead credential that
// only re-import can recover. `invalid_grant` on the PKCE exchange means the
// operator pasted a stale or wrong callback URL — recoverable by restarting
// the PKCE flow — so it is not terminal on the exchange path.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/token_refresh_service.go#L429-L451
const EXCHANGE_TERMINAL_OAUTH_CODES: ReadonlySet<string> = new Set([
  'app_session_terminated',
]);
const REFRESH_TERMINAL_OAUTH_CODES: ReadonlySet<string> = new Set([
  'app_session_terminated',
  'invalid_grant',
  'invalid_refresh_token',
  'invalid_client',
  'unauthorized_client',
  'access_denied',
]);

const readTokenResponseBody = async (
  body: AsyncGenerator<Result<Uint8Array, HttpStreamError>, void, unknown> | null,
  status: number,
): Promise<Uint8Array> => {
  if (body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body) {
    if (!chunk.ok) {
      if (chunk.error.kind === 'abort') {
        throw new ClaudeCodeOAuthRefreshError({
          kind: 'abort',
          message: 'Claude Code OAuth /token request cancelled',
          cause: chunk.error.cause,
        });
      }
      const message = chunk.error.cause instanceof Error ? chunk.error.cause.message : String(chunk.error.cause);
      throw new ClaudeCodeOAuthRefreshError({
        kind: 'transport',
        message: `Claude Code OAuth /token body read failed: ${message}`,
        status,
        cause: chunk.error.cause,
      });
    }
    const size = chunk.value.byteLength;
    if (size > MAX_OAUTH_RESPONSE_BODY_BYTES - length) {
      await body.return();
      throw new ClaudeCodeOAuthRefreshError({
        kind: 'invalid_response',
        message: `Claude Code OAuth /token returned ${status} with body exceeding ${MAX_OAUTH_RESPONSE_BODY_BYTES} bytes`,
        status,
      });
    }
    if (size === 0) continue;
    chunks.push(chunk.value);
    length += size;
  }
  if (chunks.length === 1) return chunks[0]!;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const claudeCodeTokenRequest = async (
  body: Record<string, string | number>,
  terminalCodes: ReadonlySet<string>,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<ClaudeCodeOAuthTokenResponse> => {
  const sent = await sendHttpRequest(fetcher, {
    url: CLAUDE_CODE_OAUTH_TOKEN_URL,
    method: 'POST',
    headers: [
      ['content-type', 'application/json'],
      ['user-agent', CLAUDE_CODE_OAUTH_USER_AGENT],
      ['accept', 'application/json'],
    ],
    body: encoder.encode(JSON.stringify(body)),
  }, signal ?? new AbortController().signal);

  if (!sent.ok) {
    if (sent.error.kind === 'abort') {
      throw new ClaudeCodeOAuthRefreshError({
        kind: 'abort',
        message: 'Claude Code OAuth /token request cancelled',
        cause: sent.error.cause,
      });
    }
    const message = sent.error.cause instanceof Error ? sent.error.cause.message : String(sent.error.cause);
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'transport',
      message: `Claude Code OAuth /token request failed: ${message}`,
      cause: sent.error.cause,
    });
  }

  const { status, body: responseBody } = sent.value;
  const rawBytes = await readTokenResponseBody(responseBody, status);
  const rawText = decoder.decode(rawBytes);

  let parsed: unknown;
  try {
    parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
  } catch (cause) {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'invalid_response',
      status,
      message: `Claude Code OAuth /token returned ${status} with non-JSON body: ${rawText.slice(0, 256)}`,
      cause,
    });
  }

  const root = isRecord(parsed) ? parsed : null;

  if (status < 200 || status >= 300) {
    let code: string | null = null;
    let nestedMessage: string | null = null;
    if (typeof root?.error === 'string') {
      code = root.error;
    } else if (isRecord(root?.error)) {
      if (typeof root.error.code === 'string') code = root.error.code;
      if (typeof root.error.message === 'string') nestedMessage = root.error.message;
    }
    // Anthropic's OAuth surfaces a human-readable message in
    // `error_description`; prefer that over the nested error object's
    // message and over the bare `error` code so the operator sees
    // "Refresh token revoked" rather than "invalid_grant".
    const message =
      (typeof root?.error_description === 'string' ? root.error_description : null)
      ?? (typeof root?.detail === 'string' ? root.detail : null)
      ?? nestedMessage
      ?? code
      ?? rawText.slice(0, 256);
    if (code && terminalCodes.has(code)) {
      throw new ClaudeCodeOAuthSessionTerminatedError({ code, message });
    }
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'http',
      status,
      message: `Claude Code OAuth /token returned ${status}: ${message}`,
    });
  }

  if (root === null) {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'invalid_response',
      status,
      message: 'Claude Code OAuth /token response is not an object',
    });
  }
  if (typeof root.access_token !== 'string' || root.access_token === '') {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'invalid_response',
      status,
      message: 'Claude Code OAuth /token response missing access_token',
    });
  }
  if (typeof root.expires_in !== 'number' || !Number.isFinite(root.expires_in)) {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'invalid_response',
      status,
      message: 'Claude Code OAuth /token response missing expires_in',
    });
  }
  if (root.refresh_token !== undefined && (typeof root.refresh_token !== 'string' || root.refresh_token === '')) {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'invalid_response',
      status,
      message: 'Claude Code OAuth /token response carries non-string refresh_token',
    });
  }
  if (typeof root.scope !== 'string') {
    throw new ClaudeCodeOAuthRefreshError({
      kind: 'invalid_response',
      status,
      message: 'Claude Code OAuth /token response missing scope',
    });
  }
  return {
    access_token: root.access_token,
    expires_in: root.expires_in,
    ...(typeof root.refresh_token === 'string' ? { refresh_token: root.refresh_token } : {}),
    scope: root.scope,
  };
};

// `kind: 'setup-token'` switches the exchange to request the 1-year
// inference-only bearer by adding `expires_in: 31536000` to the body —
// matches sub2api and claude-relay-service.
// https://github.com/Wei-Shaw/sub2api/blob/85a3b122545a6c914704f716a612aea00c3d7ecd/backend/internal/service/claude_oauth_service.go#L200-L203
// https://github.com/Wei-Shaw/claude-relay-service/blob/13a8158922ff7654e79950fffe086ce5cfbc080c/src/utils/oauthHelper.js#L386
// The response has no `refresh_token`; callers reading `result.refresh_token`
// after a setup-token exchange must tolerate `undefined`.
export const exchangeClaudeCodeAuthorizationCode = async (opts: {
  code: string;
  codeVerifier: string;
  state: string;
  kind: ClaudeCodeOAuthFlowKind;
  fetcher: Fetcher;
  signal?: AbortSignal;
}): Promise<ClaudeCodeOAuthTokenResponse> => {
  const body: Record<string, string | number> = {
    grant_type: 'authorization_code',
    code: opts.code,
    client_id: CLAUDE_CODE_CLIENT_ID,
    redirect_uri: CLAUDE_CODE_REDIRECT_URI,
    code_verifier: opts.codeVerifier,
    // Anthropic's /v1/oauth/token rejects exchanges that omit `state` with
    // 400 "Invalid request format", even though the standard OAuth2 RFC
    // treats state as a client-side CSRF guard only.
    state: opts.state,
  };
  if (opts.kind === 'setup-token') {
    body.expires_in = CLAUDE_CODE_SETUP_TOKEN_EXPIRES_IN_SECONDS;
  }
  return await claudeCodeTokenRequest(body, EXCHANGE_TERMINAL_OAUTH_CODES, opts.fetcher, opts.signal);
};

// `fetcher` is required because the refresh has an associated upstream
// and must flow through that upstream's proxy-aware fallback chain rather
// than direct egress.
export const refreshClaudeCodeAccessToken = async (
  refreshToken: string,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<ClaudeCodeOAuthTokenResponse> => {
  const body = {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: CLAUDE_CODE_CLIENT_ID,
  };
  return await claudeCodeTokenRequest(body, REFRESH_TERMINAL_OAUTH_CODES, fetcher, signal);
};

// The literal `code=true` query param matches what the real Claude Code CLI
// emits during sign-in. `kind: 'setup-token'` swaps the three-scope grant for
// the inference-only scope while leaving every other parameter identical.
// https://github.com/Wei-Shaw/sub2api/blob/85a3b122545a6c914704f716a612aea00c3d7ecd/backend/internal/pkg/oauth/oauth.go#L170-L183
// https://github.com/Wei-Shaw/claude-relay-service/blob/13a8158922ff7654e79950fffe086ce5cfbc080c/src/utils/oauthHelper.js#L23
export const buildClaudeCodeAuthorizeUrl = (args: {
  state: string;
  codeChallenge: string;
  kind: ClaudeCodeOAuthFlowKind;
}): string => {
  const scope = args.kind === 'setup-token'
    ? CLAUDE_CODE_OAUTH_SETUP_TOKEN_SCOPE
    : CLAUDE_CODE_OAUTH_SCOPE;
  const params = new URLSearchParams({
    client_id: CLAUDE_CODE_CLIENT_ID,
    response_type: 'code',
    code: 'true',
    redirect_uri: CLAUDE_CODE_REDIRECT_URI,
    scope,
    state: args.state,
    code_challenge: args.codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${CLAUDE_CODE_AUTHORIZE_URL}?${params.toString()}`;
};
