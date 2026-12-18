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
  type StageScope,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OutboundHttpFramedResponse,
  OutboundWebSocketResponse,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const scheduleChatGPTQuotaHeaderPersistence = (
  scope: StageScope<UpstreamServices>,
  upstream: UpstreamSnapshot,
  head: HttpResponseHead,
  isRateLimited: boolean,
): void => {
  const snapshot = parseChatGPTQuotaHeaders(new Headers(headersToPlainEntries(head.headers)), {
    now: new Date(),
    isRateLimited,
  });
  if (!hasChatGPTQuotaReading(snapshot)) return;

  const accountId = readChatGPTUpstreamSnapshotConfig(upstream).accounts[0].chatgptAccountId;
  scope.detach(async (services, log) => {
    try {
      await putChatGPTQuota(services.repo, upstream.id, accountId, snapshot);
    } catch (error) {
      log.warn('ChatGPT quota snapshot persistence failed', {
        upstreamId: upstream.id,
        accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
};

// Passively parses `x-codex-*` quota headers on 2xx and 429 HTTP responses and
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

    scheduleChatGPTQuotaHeaderPersistence(scope, req.upstream, framed.value.head, isRateLimited);
    return res;
  },
});

// Symmetric WebSocket quota-header capture for 101 upgrade headers (first turn)
// and 429 upgrade rejections on `outbound.ws.response`.
export const chatgptCaptureWebSocketQuotaStage = defineStep({
  name: 'chatgpt:capture-ws-quota',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
    },
  },
  response: {
    needs: {
      'outbound.ws.response': required<Result<OutboundWebSocketResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const wsRes = res['outbound.ws.response'];
    if (!wsRes.ok) return res;

    const isOk = wsRes.value.kind === 'ok';
    const isRateLimited = wsRes.value.kind === 'error-body' && wsRes.value.head.status === 429;
    if (!isOk && !isRateLimited) return res;

    scheduleChatGPTQuotaHeaderPersistence(scope, req.upstream, wsRes.value.head, isRateLimited);
    return res;
  },
});
