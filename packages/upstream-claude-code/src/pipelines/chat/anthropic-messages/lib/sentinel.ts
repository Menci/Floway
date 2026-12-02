import { logWarn } from '../../../../log.ts';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccountCredential,
} from '../../../../state.ts';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { ProtocolError, UpstreamsRepoSlim } from '@floway-dev/upstream';

// Credential-class terminal sentinels on upstream 400/403 bodies signaling a
// permanently disabled or OAuth-banned organization. Mirrors sub2api
// `ratelimit_service.go:208-214` and CRS `claudeRelayService.js:140-153`.
const ORG_DISABLED_400_SENTINEL = 'organization has been disabled';
const ORG_BANNED_403_SENTINEL = 'oauth authentication is currently not allowed';

export interface ClaudeCodeTerminalSentinelMatch {
  readonly reason: 'org_disabled_400_sentinel' | 'org_banned_403_sentinel';
  readonly message: string;
}

export const detectClaudeCodeTerminalSentinel = (
  status: number,
  body: ProtocolError['body'],
): ClaudeCodeTerminalSentinelMatch | null => {
  if (status !== 400 && status !== 403) return null;
  if (!isJsonObject(body)) return null;
  const errorField = body.error;
  if (typeof errorField !== 'object' || errorField === null || Array.isArray(errorField)) return null;
  const { type, message } = errorField as { type?: unknown; message?: unknown };
  if (typeof type !== 'string' || typeof message !== 'string') return null;
  const lowered = message.toLowerCase();
  if (status === 400 && type === 'invalid_request_error' && lowered.includes(ORG_DISABLED_400_SENTINEL)) {
    return {
      reason: 'org_disabled_400_sentinel',
      message: `Organization disabled by Anthropic — re-import will not recover; contact support: ${message}`,
    };
  }
  if (status === 403 && type === 'permission_error' && lowered.includes(ORG_BANNED_403_SENTINEL)) {
    return {
      reason: 'org_banned_403_sentinel',
      message: `Organization banned from OAuth by Anthropic — re-import will not recover; contact support: ${message}`,
    };
  }
  return null;
};

export const persistClaudeCodeTerminalState = async (
  repo: UpstreamsRepoSlim,
  upstreamId: string,
  terminalMessage: string,
  reason: ClaudeCodeTerminalSentinelMatch['reason'],
  upstreamStatus: number,
): Promise<void> => {
  const flippedAt = new Date().toISOString();
  let previousAccount!: ClaudeCodeAccountCredential;
  await repo.saveState(upstreamId, current => {
    const state = readClaudeCodeUpstreamState(current);
    previousAccount = state.accounts[0];
    if (previousAccount.state !== 'active') return state;
    return replaceSoleAccount(state, account => ({
      ...account,
      state: 'refresh_failed',
      stateMessage: terminalMessage,
      stateUpdatedAt: flippedAt,
      accessToken: null,
    }));
  });
  if (previousAccount.state !== 'active') return;
  logWarn('claude_code_account_state_flip', {
    upstream_id: upstreamId,
    account_uuid: previousAccount.accountUuid,
    from_state: previousAccount.state,
    to_state: 'refresh_failed',
    reason,
    upstream_status: upstreamStatus,
    message: terminalMessage,
  });
};
