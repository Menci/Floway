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
  HttpTransportFailure,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

// Best-effort passive quota harvest from data-plane response headers via
// `scope.detach`. Responses lacking quota headers leave any persisted snapshot
// intact, and parse or storage faults log warnings while returning the caller's
// response intact.
export const detachCopilotQuotaCapture = (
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

// Mounted downstream of `copilotAuthenticateRequestStage` so passive quota
// harvesting observes strictly data-plane responses and skips token-exchange
// short-circuits.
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
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const head = res['outbound.http.head'];
    if (head.ok) {
      detachCopilotQuotaCapture(req.upstream.id, head.value.headers, scope);
    }
    return res;
  },
});
