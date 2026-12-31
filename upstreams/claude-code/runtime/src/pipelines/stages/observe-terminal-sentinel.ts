import { flipClaudeCodeAccountToRefreshFailed } from '../../access-token.ts';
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
} from '@floway-dev/upstream';

const extractErrorBodyText = (error: OperationError<AnthropicErrorBodyEx>): string | null => {
  if (error.kind === 'protocol') return JSON.stringify(error.error);
  if (error.kind === 'raw') {
    if (error.body.kind === 'json') return JSON.stringify(error.body.value);
    return formatBufferedBodySnippet(error.body);
  }
  return null;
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
            await flipClaudeCodeAccountToRefreshFailed(
              services.repo.upstreams,
              req.upstream.id,
              sentinel.message,
              { reason: sentinel.reason, upstream_status: status },
              true,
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
