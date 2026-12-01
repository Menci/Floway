import type { ClaudeCodeOAuthRefreshError } from '../../../../auth/oauth.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import {
  httpDialError,
  protocolErrorDebugFields,
  type FormatProtocolError,
  type UpstreamExitFacts,
} from '@floway-dev/upstream';

// https://platform.claude.com/docs/en/api/errors
export const formatAnthropicError: FormatProtocolError = (status, message, diagnostic) => ({
  type: 'error',
  error: {
    type: status === 429 ? 'rate_limit_error' : status !== null && status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error',
    message,
    ...protocolErrorDebugFields(diagnostic),
  },
});

type AnthropicErrorAnswer = {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamExitFacts<'anthropicMessages'>['outcome'];
};

export const localAnthropicError = (
  status: number,
  error: { type: string; message: string; retry_at?: string },
  headers: HttpHeaders = [],
): AnthropicErrorAnswer => ({
  http: { status, statusText: '', headers: [['content-type', 'application/json'], ...headers], body: null },
  outcome: { kind: 'error', source: 'local', error: { type: 'error', error } },
});

export const unavailableAnthropicError = (message: string): AnthropicErrorAnswer =>
  localAnthropicError(503, { type: 'claude_code_upstream_unavailable', message });

export const rateLimitedAnthropicError = (reset: string, retryAfterSeconds: number): AnthropicErrorAnswer =>
  localAnthropicError(429, {
    type: 'claude_code_rate_limited',
    message: `Claude Code upstream rate-limited until ${reset}`,
    retry_at: reset,
  }, [['retry-after', String(retryAfterSeconds)]]);

export const abortedAnthropicError = (cause: unknown): AnthropicErrorAnswer => ({
  http: null,
  outcome: httpDialError({ kind: 'abort', cause }, formatAnthropicError),
});

export const refreshFailedAnthropicError = (error: ClaudeCodeOAuthRefreshError): AnthropicErrorAnswer => {
  if (error.kind === 'abort') return abortedAnthropicError(error.cause);
  if (error.kind === 'transport') {
    return { http: null, outcome: httpDialError({ kind: 'transport', cause: error.cause }, formatAnthropicError) };
  }
  const status = error.kind === 'http' && error.status === 429 ? 429 : 502;
  return {
    http: null,
    outcome: { kind: 'error', source: 'upstream', error: formatAnthropicError(status, error.message) },
  };
};
