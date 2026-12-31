import { readChatGPTUpstreamSnapshotConfig } from '../../../config.ts';
import {
  hasChatGPTQuotaReading,
  parseChatGPTQuotaHeaders,
  putChatGPTQuota,
} from '../../../quota.ts';
import type { ChatGPTQuotaSnapshot } from '../../../state.ts';
import {
  defineStep,
  headersToPlainEntries,
  required,
  service,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  OperationError,
  OperationOk,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const detachChatGPTQuotaPersistence = (
  detach: StageScope<UpstreamServices>['detach'],
  upstreamId: string,
  accountId: string | null,
  snapshot: ChatGPTQuotaSnapshot,
  failureMessage: string,
  metricLimit?: string,
): void => {
  detach(async (services, log) => {
    try {
      await putChatGPTQuota(services.repo, upstreamId, accountId, snapshot, metricLimit);
    } catch (error) {
      log.warn(failureMessage, {
        upstreamId,
        accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
};

// Passively parses `x-codex-*` quota headers on 2xx and 429 operation
// responses (HTTP and WebSocket alike) and persists snapshots via detached
// background work when readings are present.
export const chatgptCaptureQuotaStage = defineStep({
  name: 'chatgpt:capture-quota',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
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
    let isRateLimited: boolean;
    if (opRes.ok) {
      head = opRes.value.head;
      isRateLimited = false;
    } else if (
      (opRes.error.kind === 'protocol' || opRes.error.kind === 'raw')
      && opRes.error.head.status === 429
    ) {
      head = opRes.error.head;
      isRateLimited = true;
    } else {
      return res;
    }

    const snapshot = parseChatGPTQuotaHeaders(new Headers(headersToPlainEntries(head.headers)), {
      now: new Date(),
      isRateLimited,
    });
    if (!hasChatGPTQuotaReading(snapshot)) return res;

    const accountId = readChatGPTUpstreamSnapshotConfig(req.upstream).accounts[0].chatgptAccountId;
    detachChatGPTQuotaPersistence(
      scope.detach,
      req.upstream.id,
      accountId,
      snapshot,
      'ChatGPT quota snapshot persistence failed',
      // These windows come from x-codex-* even when x-codex-active-limit names another limit.
      // https://github.com/openai/codex/blob/6c0c6759d0617d7670826b61aca0a931bbb6db1f/codex-rs/codex-api/src/rate_limits.rs#L53-L80
      'codex',
    );

    return res;
  },
});
