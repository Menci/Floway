import {
  defineStep,
  headersToPlainEntries,
  required,
  service,
  type Logger,
  type Result,
} from '@floway-dev/pipeline';
import {
  recordUpstreamMetrics,
  type HttpTransportFailure,
  type OutboundHttpFramedResponse,
  type UpstreamModel,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import {
  parseClaudeCodeQuotaHeaders,
  type ClaudeCodeQuotaSnapshot,

  readClaudeCodeUpstreamState,
  replaceSoleAccount,
  type ClaudeCodeAccountCredential,
} from '@floway-dev/upstream-claude-code-shared';
import { claudeCodeQuotaMetrics } from '@floway-dev/upstream-claude-code-shared';

const persistClaudeCodeQuotaSnapshot = async (
  repo: UpstreamRuntimeRepo,
  upstreamId: string,
  modelId: string,
  snapshot: ClaudeCodeQuotaSnapshot,
  log: Logger,
): Promise<void> => {
  // Stamp ahead of the write so a retry on a lost CAS race writes an identical document.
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
  // Emit a transition log solely when quota status changes to keep steady-state traffic quiet.
  if (priorStatus !== snapshot.status) {
    log.info('claude_code_quota_state_transition', {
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

// Passively captures `anthropic-ratelimit-*` headers from 2xx and 429
// responses and persists quota snapshots via detached background work.
export const claudeCodeCaptureQuotaStage = defineStep({
  name: 'claude-code:capture-quota',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: {
      'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const framed = res['outbound.http.framed'];
    if (!framed.ok) return res;

    if (
      framed.value.kind === 'ok'
      || (framed.value.kind === 'error-body' && framed.value.head.status === 429)
    ) {
      const snapshot = parseClaudeCodeQuotaHeaders(new Headers(headersToPlainEntries(framed.value.head.headers)));
      if (Object.keys(snapshot.raw).length > 0) {
        const upstreamModelId = req.model.upstreamModelId;
        scope.detach(async (services, log) => {
          try {
            await persistClaudeCodeQuotaSnapshot(
              services.repo,
              req.upstream.id,
              upstreamModelId,
              snapshot,
              log,
            );
          } catch (error) {
            log.warn('Claude Code quota snapshot persistence failed', {
              upstreamId: req.upstream.id,
              model: upstreamModelId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      }
    }

    return res;
  },
});
