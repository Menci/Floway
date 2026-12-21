import { logWarn } from '../../log.ts';
import { detectClaudeCodeTerminalSentinel } from '../../terminal-sentinel.ts';
import {
  defineStep,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBodyEx } from '@floway-dev/protocols/anthropic-messages';
import {
  formatBufferedBodySnippet,
  PROTOCOL_OPS,
  type OperationError,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStateRepo,
} from '@floway-dev/upstream';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccountCredential,
} from '@floway-dev/upstream-claude-code-shared';

const extractErrorBodyText = (error: OperationError<AnthropicErrorBodyEx>): string | null => {
  if (error.kind === 'protocol') return JSON.stringify(error.error);
  if (error.kind === 'raw') {
    if (error.body.kind === 'json') return JSON.stringify(error.body.value);
    return formatBufferedBodySnippet(error.body);
  }
  return null;
};

// Flips active accounts to `refresh_failed` upon 400/403 terminal sentinel
// observation while preserving any earlier non-active diagnostic state.
const persistClaudeCodeTerminalAccountState = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  terminalMessage: string,
  reason: string,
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

// Detects credential-class 400/403 terminal sentinels from upstream error
// responses and schedules a detached account state transition while returning
// the upstream response verbatim.
export const claudeCodeObserveTerminalSentinelStage = defineStep({
  name: `claude-code:${PROTOCOL_OPS.anthropicMessages.slug}:observe-terminal-sentinel`,
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
    },
  },
  response: {
    needs: {
      response: required<Result<unknown, OperationError<AnthropicErrorBodyEx>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (
      !res.response.ok
      && (res.response.error.kind === 'protocol' || res.response.error.kind === 'raw')
      && (res.response.error.head.status === 400 || res.response.error.head.status === 403)
    ) {
      const status = res.response.error.head.status;
      const bodyText = extractErrorBodyText(res.response.error);
      const sentinel = bodyText === null ? null : detectClaudeCodeTerminalSentinel(status, bodyText);
      if (sentinel !== null) {
        logWarn('claude_code_terminal_sentinel_detected', {
          upstream_id: req.upstream.id,
          upstream_status: status,
          reason: sentinel.reason,
        });
        scope.detach(async (services, log) => {
          try {
            await persistClaudeCodeTerminalAccountState(
              services.repo.upstreams,
              req.upstream.id,
              sentinel.message,
              sentinel.reason,
              status,
            );
          } catch (error) {
            log.warn('Claude Code terminal sentinel state flip failed', {
              upstreamId: req.upstream.id,
              upstreamStatus: status,
              reason: sentinel.reason,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      }
    }

    return res;
  },
});
