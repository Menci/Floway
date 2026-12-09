import { parseCopilotSnapshotAuth, resolveCopilotToken } from './auth.ts';
import {
  buildCopilotHeaders,
  type CopilotWireIdentity,
} from '../../../auth.ts';
import {
  parseCopilotQuotaHeaders,
  putCopilotQuota,
  type CopilotQuotaSnapshot,
  type QuotaHeaderSource,
} from '../../../quota.ts';
import type {
  HttpHeaders,
  Result,
  StageScope,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OperationErrorResponse,
  UpstreamModel,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

// Best-effort passive quota harvest from response headers via scope.detach.
// A response with no quota headers leaves any persisted snapshot untouched,
// and malformed headers or storage blips never fail the caller's response.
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

export interface DispatchCopilotHttpInput<
  Req extends { readonly upstream: UpstreamSnapshot; readonly model: UpstreamModel },
  Res extends { readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure> },
> {
  readonly req: Req;
  readonly path: string;
  readonly body: HttpRequestBody;
  readonly wireModelId: string;
  readonly identity?: CopilotWireIdentity;
  readonly interactionType?: string;
  readonly extraHeaders?: HttpHeaders;
  readonly next: (
    wireReq: Req & {
      readonly 'outbound.http.url': string;
      readonly 'outbound.http.method': string;
      readonly 'outbound.http.headers': HttpHeaders;
      readonly 'outbound.http.body': HttpRequestBody;
    },
  ) => Promise<Res>;
  readonly scope: Pick<StageScope<UpstreamServices>, 'services' | 'signal' | 'detach' | 'log'>;
}

export const dispatchCopilotHttp = async <
  Req extends { readonly upstream: UpstreamSnapshot; readonly model: UpstreamModel },
  Res extends { readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure> },
>(
  input: DispatchCopilotHttpInput<Req, Res>,
): Promise<(Res & { readonly model?: UpstreamModel }) | OperationErrorResponse<never>> => {
  const { req, path, body, wireModelId, scope } = input;
  const auth = parseCopilotSnapshotAuth(req.upstream);
  // Token exchange dials GitHub through the raw per-upstream fetcher so live
  // Copilot Bearer token JSON never enters request dumps.
  const tokenResult = await resolveCopilotToken(
    auth,
    scope.services.http.fetcher(req.upstream),
    scope.services.repo,
    scope.signal,
    scope.log,
  );
  if (!tokenResult.ok) {
    return tokenResult.error;
  }

  const wireHeaders = buildCopilotHeaders(tokenResult.value.token, {
    ...(input.identity === undefined ? {} : { identity: input.identity }),
    ...(input.interactionType === undefined ? {} : { interactionType: input.interactionType }),
    ...(input.extraHeaders === undefined ? {} : { extraHeaders: input.extraHeaders }),
  });

  const res = await input.next({
    ...req,
    'outbound.http.url': `${tokenResult.value.baseUrl}${path}`,
    'outbound.http.method': 'POST',
    'outbound.http.headers': wireHeaders,
    'outbound.http.body': body,
  });

  const head = res['outbound.http.head'];
  if (head.ok) {
    detachCopilotQuotaCapture(req.upstream.id, head.value.headers, scope);
  }

  if (wireModelId !== req.model.upstreamModelId) {
    return {
      ...res,
      model: { ...req.model, upstreamModelId: wireModelId },
    };
  }

  return res;
};
