import { buildCopilotHeaders } from '../../../auth.ts';
import { parseCopilotSnapshotAuth, resolveCopilotToken } from '../lib/auth.ts';
import {
  defineStep,
  deleteHeader,
  ok,
  optional,
  required,
  service,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { SseReadableFrame } from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

// Mounts between protocol response decoding and `copilotCaptureQuotaStage` /
// `readHttpResponseStage`: resolves a Copilot session token through the raw
// per-upstream fetcher so token exchanges stay outside request dumps, prefixes
// relative endpoint paths with `token.baseUrl`, layers protocol-specific
// headers over Copilot's default identity headers while keeping `Authorization`
// owned by the minted Bearer token, and short-circuits token-exchange failures
// through the standard response decoder while bypassing downstream quota
// capture.
export const copilotAuthenticateRequestStage = defineStep({
  name: 'copilot:authenticate-request',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      'outbound.http.url': required<string>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      'outbound.http.url': required<string>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    'outbound.http.body': optional<Result<HttpResponseBody<SseReadableFrame>, HttpTransportFailure>>(),
    'outbound.http.dialStartedAt': optional<number>(),
  },
  execute: async (req, scope) => {
    const auth = parseCopilotSnapshotAuth(req.upstream);
    const tokenResult = await resolveCopilotToken(
      auth,
      scope.services.http.fetcher(req.upstream),
      scope.services.repo,
      scope.signal,
      scope.log,
    );
    if (!tokenResult.ok) {
      const failure = tokenResult.error;
      return {
        'outbound.http.head': failure['outbound.http.head'],
        ...(failure.response.error.kind === 'raw'
          ? { 'outbound.http.body': ok(failure.response.error.body) }
          : {}),
        ...(failure['outbound.http.dialStartedAt'] === undefined
          ? {}
          : { 'outbound.http.dialStartedAt': failure['outbound.http.dialStartedAt'] }),
      };
    }

    const rawUrl = req['outbound.http.url'];
    const url = rawUrl.startsWith('/') ? `${tokenResult.value.baseUrl}${rawUrl}` : rawUrl;
    const extraHeaders = deleteHeader(req['outbound.http.headers'], 'authorization');
    const headers = buildCopilotHeaders(tokenResult.value.token, { extraHeaders });

    return await scope.next({
      ...req,
      'outbound.http.url': url,
      'outbound.http.headers': headers,
    });
  },
});
