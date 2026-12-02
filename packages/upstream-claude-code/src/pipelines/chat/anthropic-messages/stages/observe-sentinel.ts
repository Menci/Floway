import { logWarn } from '../../../../log.ts';
import {
  detectClaudeCodeTerminalSentinel,
  persistClaudeCodeTerminalState,
} from '../lib/sentinel.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type UpstreamOutcome,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const observeSentinelStage = upstreamOperationFacts<'anthropicMessages'>().defineStage({
  name: 'claude-code:observe-sentinel',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'error' || back.outcome.error.source !== 'upstream') {
      return back;
    }
    const status = back.outcome.error.status ?? back.http?.status;
    if (status === undefined) return back;
    const match = detectClaudeCodeTerminalSentinel(status, back.outcome.error.body);
    if (match === null) return back;

    const upstreamId = facts.upstream.id;
    logWarn('claude_code_terminal_sentinel_detected', {
      upstream_id: upstreamId,
      upstream_status: status,
      reason: match.reason,
    });
    scope.detach(async workerScope => {
      await persistClaudeCodeTerminalState(
        workerScope.services.repo.upstreams,
        upstreamId,
        match.message,
        match.reason,
        status,
      );
    });
    return back;
  },
});
