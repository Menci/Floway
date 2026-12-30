import { logWarn } from './log.ts';

// Credential-class terminal sentinels on the data-plane response body. Both
// signal a permanently disabled org that no retry, refresh, or re-import
// can recover — the operator must contact Anthropic. Matching the
// lowercased error.message substring mirrors sub2api and CRS.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/ratelimit_service.go#L208-L214
const ORG_DISABLED_400_SENTINEL = 'organization has been disabled';
const ORG_BANNED_403_SENTINEL = 'oauth authentication is currently not allowed';

interface ParsedAnthropicErrorShape {
  error?: { type?: unknown; message?: unknown };
}

export interface ClaudeCodeTerminalSentinel {
  readonly reason: 'org_disabled_400_sentinel' | 'org_banned_403_sentinel';
  readonly message: string;
}

export const detectClaudeCodeTerminalSentinel = (status: number, bodyText: string): ClaudeCodeTerminalSentinel | null => {
  if (status !== 400 && status !== 403) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    logWarn('claude_code_unparseable_error_body', { status, body_snippet: bodyText.slice(0, 256) });
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const error = (parsed as ParsedAnthropicErrorShape).error;
  if (typeof error !== 'object' || error === null) return null;
  const type = error.type;
  const message = error.message;
  if (typeof type !== 'string' || typeof message !== 'string') return null;
  const lowered = message.toLowerCase();
  if (status === 400 && type === 'invalid_request_error' && lowered.includes(ORG_DISABLED_400_SENTINEL)) {
    return { reason: 'org_disabled_400_sentinel', message: `Organization disabled by Anthropic — re-import will not recover; contact support: ${message}` };
  }
  if (status === 403 && type === 'permission_error' && lowered.includes(ORG_BANNED_403_SENTINEL)) {
    return { reason: 'org_banned_403_sentinel', message: `Organization banned from OAuth by Anthropic — re-import will not recover; contact support: ${message}` };
  }
  return null;
};
