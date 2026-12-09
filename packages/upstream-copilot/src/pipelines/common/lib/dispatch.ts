import {
  buildCopilotHeaders,
  parseCopilotSnapshotAuth,
  resolveCopilotToken,
  type CopilotWireIdentity,
} from '../../../auth.ts';
import { detachCopilotQuotaCapture } from '../../../quota.ts';
import {
  err,
  type Err,
  type HttpHeaders,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  responseHeadOf,
  withUsageModelKey,
  type UpstreamError,
  type UpstreamModel,
  type UpstreamOk,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface DispatchCopilotHttpInput<
  Req extends { readonly upstream: UpstreamSnapshot; readonly model: UpstreamModel },
  Res extends { readonly response: Result<UpstreamOk<unknown>, UpstreamError> },
> {
  readonly req: Req;
  readonly path: string;
  readonly body: HttpRequestBody;
  readonly wireModelId: string;
  readonly emitUsageModelKey?: boolean;
  readonly identity?: CopilotWireIdentity;
  readonly interactionType?: string;
  readonly extraHeaders?: HttpHeaders;
  readonly next: (
    wireReq: Req & {
      readonly 'http.url': string;
      readonly 'http.method': string;
      readonly 'http.headers': HttpHeaders;
      readonly 'http.body': HttpRequestBody;
    },
  ) => Promise<Res>;
  readonly scope: Pick<StageScope<UpstreamServices>, 'services' | 'signal' | 'detach' | 'log'>;
}

export const dispatchCopilotHttp = async <
  Req extends { readonly upstream: UpstreamSnapshot; readonly model: UpstreamModel },
  Res extends { readonly response: Result<UpstreamOk<unknown>, UpstreamError> },
>(
  input: DispatchCopilotHttpInput<Req, Res>,
): Promise<Res | { readonly response: Err<UpstreamError> }> => {
  const { req, path, body, wireModelId, scope } = input;
  const auth = parseCopilotSnapshotAuth(req.upstream);
  // Token exchange dials GitHub through the raw per-upstream fetcher so live
  // Copilot Bearer token JSON never enters request dumps or TTFT timing.
  const tokenResult = await resolveCopilotToken(
    auth,
    scope.services.http.fetcher(req.upstream),
    scope.services.repo,
    scope.signal,
    scope.log,
  );
  if (!tokenResult.ok) {
    return { response: err(tokenResult.error) };
  }

  const wireHeaders = buildCopilotHeaders(tokenResult.value.token, {
    ...(input.identity === undefined ? {} : { identity: input.identity }),
    ...(input.interactionType === undefined ? {} : { interactionType: input.interactionType }),
    ...(input.extraHeaders === undefined ? {} : { extraHeaders: input.extraHeaders }),
  });

  const res = await input.next({
    ...req,
    'http.url': `${tokenResult.value.baseUrl}${path}`,
    'http.method': 'POST',
    'http.headers': wireHeaders,
    'http.body': body,
  });

  const head = responseHeadOf(res.response);
  if (head !== null) {
    detachCopilotQuotaCapture(req.upstream.id, head.headers, scope);
  }

  if (input.emitUsageModelKey !== false && wireModelId !== req.model.upstreamModelId && res.response.ok) {
    return {
      ...res,
      response: withUsageModelKey(res.response, wireModelId),
    };
  }

  return res;
};
