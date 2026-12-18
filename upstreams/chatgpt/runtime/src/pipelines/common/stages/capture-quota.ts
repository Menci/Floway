import { readChatGPTUpstreamSnapshotConfig } from '../../../config.ts';
import {
  hasChatGPTQuotaReading,
  parseChatGPTQuotaHeaders,
  putChatGPTQuota,
} from '../../../quota.ts';
import {
  defineStep,
  headersToPlainEntries,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  OperationError,
  OperationOk,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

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
    scope.detach(async (services, log) => {
      try {
        await putChatGPTQuota(services.repo, req.upstream.id, accountId, snapshot);
      } catch (error) {
        log.warn('ChatGPT quota snapshot persistence failed', {
          upstreamId: req.upstream.id,
          accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    return res;
  },
});
