import { detectClaudeCodeTerminalSentinel } from '../../../../detection.ts';
import { logWarn } from '../../../../log.ts';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccountCredential,
} from '../../../../state.ts';
import {
  defineStep,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import {
  formatBufferedBodySnippet,
  UPSTREAM_OPS,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStateRepo,
} from '@floway-dev/upstream';

const extractErrorBodyText = (error: OperationError<AnthropicErrorBody>): string | null => {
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
  name: `claude-code:${UPSTREAM_OPS.anthropicMessages.slug}:observe-terminal-sentinel`,
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
    },
  },
  response: {
    needs: {
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<unknown, OperationError<AnthropicErrorBody>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (
      !res.response.ok
      && res['outbound.http.head'].ok
      && (res['outbound.http.head'].value.status === 400 || res['outbound.http.head'].value.status === 403)
    ) {
      const status = res['outbound.http.head'].value.status;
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
