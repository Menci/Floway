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
  HttpTransportFailure,
  OutboundHttpFramedResponse,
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

// Mounted below `decode-protocol-response` reading `'outbound.http.framed'`
// (and downstream of `copilotAuthenticateRequestStage`) so passive quota
// harvesting observes strictly 2xx and 429 data-plane responses and skips
// token-exchange short-circuits, 401/5xx errors, and body-read failures.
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
      'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const framed = res['outbound.http.framed'];
    if (
      framed.ok
      && (framed.value.kind === 'ok' || (framed.value.kind === 'error-body' && framed.value.head.status === 429))
    ) {
      detachCopilotQuotaCapture(req.upstream.id, framed.value.head.headers, scope);
    }
    return res;
  },
});
