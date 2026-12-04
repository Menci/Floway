import { detectClaudeCodeTerminalSentinel } from '../../../../detection.ts';
import { logInfo, logWarn } from '../../../../log.ts';
import type { ClaudeCodeUpstreamData } from '../../../../models.ts';
import { parseClaudeCodeQuotaHeaders, type ClaudeCodeQuotaSnapshot } from '../../../../quota.ts';
import {
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccountCredential,
} from '../../../../state.ts';
import { claudeCodeQuotaMetrics } from '../../../../upstream-metrics.ts';
import { headersToPlainEntries, required } from '@floway-dev/pipeline';
import {
  defineUpstreamOpFacts,
  recordUpstreamMetrics,
  type UpstreamRuntimeRepo,
  type UpstreamsRepoSlim,
} from '@floway-dev/upstream';

const space = defineUpstreamOpFacts<'anthropicMessages'>();
const textDecoder = new TextDecoder();

const persistClaudeCodeQuotaSnapshot = async (
  repo: UpstreamRuntimeRepo,
  upstreamId: string,
  modelId: string,
  snapshot: ClaudeCodeQuotaSnapshot,
): Promise<void> => {
  // Stamped before the write so a replay on a lost race produces the same document.
  const fetchedAt = Date.now();
  let previousAccount!: ClaudeCodeAccountCredential;
  await repo.upstreams.saveState(upstreamId, current => {
    const state = readClaudeCodeUpstreamState(current);
    previousAccount = state.accounts[0];
    return replaceSoleAccount(state, account => ({
      ...account,
      quotaSnapshot: { fetchedAt, modelId, data: snapshot },
    }));
  });
  await recordUpstreamMetrics(repo, upstreamId, claudeCodeQuotaMetrics(snapshot), fetchedAt);
  const priorStatus = previousAccount.quotaSnapshot === null ? null : previousAccount.quotaSnapshot.data.status;
  // Log only on status transition so steady-state traffic does not flood logs.
  if (priorStatus !== snapshot.status) {
    logInfo('claude_code_quota_state_transition', {
      upstream_id: upstreamId,
      account_uuid: previousAccount.accountUuid,
      from_status: priorStatus,
      to_status: snapshot.status,
      reset_at_iso: snapshot.reset,
      representative_claim: snapshot.representativeClaim,
      model: modelId,
    });
  }
};

// Terminal flip from passive 400/403 sentinel observation. Returns the state
// unchanged if a sibling already flipped the account out of `active`, keeping
// the first diagnostic signal on the dashboard.
const persistClaudeCodeTerminalAccountState = async (
  repo: UpstreamsRepoSlim,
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

// Mounted directly above `parseResponse`: passively inspects parsed 400/403
// `outcome.error` bodies for org-disabled/banned sentinels (zero stream cloning)
// and parses `anthropic-ratelimit-unified-*` headers on 2xx/429 responses,
// persisting both via `scope.detach`.
export const claudeCodeObserveResponseStage = space.defineStage({
  name: 'claude-code:anthropicMessages:observe-response',
  through: {
    request: {
      needs: {
        upstream: required,
        model: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.http === null) return answer;

    const { status, headers } = answer.http;
    const upstreamModelId = (facts.model.upstreamData as ClaudeCodeUpstreamData).upstreamModelId;

    if ((status >= 200 && status < 300) || status === 429) {
      const snapshot = parseClaudeCodeQuotaHeaders(new Headers(headersToPlainEntries(headers)));
      if (Object.keys(snapshot.raw).length > 0) {
        scope.detach(async workerScope => {
          await persistClaudeCodeQuotaSnapshot(
            workerScope.services.repo,
            facts.upstream.id,
            upstreamModelId,
            snapshot,
          );
        });
      }
    }

    if ((status === 400 || status === 403) && answer.outcome.kind === 'error') {
      const bodyText = answer.outcome.error.body === null
        ? ''
        : textDecoder.decode(answer.outcome.error.body);
      const sentinel = detectClaudeCodeTerminalSentinel(status, bodyText);
      if (sentinel !== null) {
        logWarn('claude_code_terminal_sentinel_detected', {
          upstream_id: facts.upstream.id,
          upstream_status: status,
          reason: sentinel.reason,
        });
        scope.detach(async workerScope => {
          await persistClaudeCodeTerminalAccountState(
            workerScope.services.repo.upstreams,
            facts.upstream.id,
            sentinel.message,
            sentinel.reason,
            status,
          );
        });
      }
    }

    return answer;
  },
});
