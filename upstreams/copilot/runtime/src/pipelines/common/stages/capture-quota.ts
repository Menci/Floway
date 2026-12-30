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
import type {
  HttpResponseHead,
  OperationError,
  OperationOk,
  UpstreamServices,
  UpstreamSnapshot,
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

// Mounted above `decode-protocol-response` (and below
// `copilotAuthenticateRequestStage`) so passive quota harvesting observes
// strictly decoded 2xx and 429 data-plane responses and skips token-exchange
// short-circuits, 401/5xx errors, and transport/contract failures.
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
    detachCopilotQuotaCapture(req.upstream.id, head.headers, scope);
    return res;
  },
});
