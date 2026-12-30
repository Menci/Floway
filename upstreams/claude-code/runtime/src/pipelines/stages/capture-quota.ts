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
  type HttpResponseHead,
  type OperationError,
  type OperationOk,
  type UpstreamModel,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import {
  claudeCodeQuotaMetrics,
  parseClaudeCodeQuotaHeaders,
  type ClaudeCodeAccountCredential,
  type ClaudeCodeQuotaSnapshot,
  readClaudeCodeUpstreamState,
  replaceSoleAccount,
} from '@floway-dev/upstream-claude-code-shared';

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
      response: required<Result<OperationOk<unknown>, OperationError<unknown>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const opRes = res.response;

    let head: HttpResponseHead;
    if (opRes.ok) {
      head = opRes.value.head;
    } else if (
      (opRes.error.kind === 'protocol' || opRes.error.kind === 'raw')
      && opRes.error.head.status === 429
    ) {
      head = opRes.error.head;
    } else {
      return res;
    }

    const snapshot = parseClaudeCodeQuotaHeaders(new Headers(headersToPlainEntries(head.headers)));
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

    return res;
  },
});
