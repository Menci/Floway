import {
  parseCopilotQuotaHeaders,
  putCopilotQuota,
  type CopilotQuotaSnapshot,
  type QuotaHeaderSource,
} from '../../../quota.ts';
import {
  defineStep,
  required,
  service,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  operationResponseHead,
  type OperationError,
  type OperationOk,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Best-effort passive quota harvest from data-plane response headers via
// `scope.detach`. Responses lacking quota headers leave any persisted snapshot
// intact, and parse or storage faults log warnings while returning the caller's
// response intact.
const detachCopilotQuotaCapture = (
  upstreamId: string,
  headers: QuotaHeaderSource,
  scope: Pick<StageScope<UpstreamServices>, 'detach' | 'log'>,
): void => {
  let snapshot: CopilotQuotaSnapshot | null;
  try {
    snapshot = parseCopilotQuotaHeaders(headers, new Date());
  } catch (error) {
    scope.log.warn(`Failed to parse Copilot quota snapshot for ${upstreamId}`, { error });
    return;
  }
  if (snapshot === null) return;
  scope.detach(async (services, log) => {
    try {
      await putCopilotQuota(upstreamId, snapshot, services.repo);
    } catch (error) {
      log.warn(`Failed to persist Copilot quota snapshot for ${upstreamId}`, { error });
    }
  });
};

// Mounted between `copilotAuthenticateRequestStage` and
// `decode-protocol-response` so passive quota harvesting observes only decoded
// 2xx and 429 data-plane responses and bypasses token-exchange short-circuits.
export const copilotCaptureQuotaStage = defineStep({
  name: 'copilot:capture-quota',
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
    const head = operationResponseHead(opRes);
    if (head === null || (!opRes.ok && head.status !== 429)) {
      return res;
    }
    detachCopilotQuotaCapture(req.upstream.id, head.headers, scope);
    return res;
  },
});
