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
  HttpTransportFailure,
  OutboundHttpFramedResponse,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

// Passively parses `x-codex-*` quota headers on 2xx and 429 responses and
// persists snapshots via detached background work when readings are present.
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
      'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const framed = res['outbound.http.framed'];
    if (!framed.ok) return res;

    const isOk = framed.value.kind === 'ok';
    const isRateLimited = framed.value.kind === 'error-body' && framed.value.head.status === 429;
    if (!isOk && !isRateLimited) return res;

    const { head } = framed.value;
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
