import {
  parseCopilotQuotaHeaders,
  putCopilotQuota,
  type CopilotQuotaSnapshot,
  type QuotaHeaderSource,
} from '../../../quota.ts';
import {
  required,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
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
export const copilotCaptureQuotaStage: Step<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
> = upstreamBaseSpace.stage.step({
  name: 'copilot:capture-quota',
  request: {
    needs: {
      upstream: required,
    },
  },
  response: {
    needs: {
      'outbound.http.head': required,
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
