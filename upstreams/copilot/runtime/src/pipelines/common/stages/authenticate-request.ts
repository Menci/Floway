import { invalidateCopilotToken, type CopilotAuth } from '../../../auth.ts';
import { parseCopilotConfigFromSnapshot } from '../../../config.ts';
import type { CopilotTokenEntry } from '../../../state.ts';
import { resolveCopilotToken } from '../lib/auth.ts';
import {
  defineSpace,
  defineStep,
  required,
  service,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import {
  abortedError,
  isUnauthorizedOperationResponse,
  type OAuthDetach,
  type OperationError,
  type OperationOk,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const copilotAuthSpace = defineSpace<{
  'copilot.auth': CopilotTokenEntry;
}>();

// Mounts before `build-http-request`, protocol response decoding, and passive
// quota capture: resolves a Copilot session token through the raw per-upstream
// fetcher, short-circuits with a typed `OperationError` directly on
// token-exchange failure, supplies `copilot.auth` so `build-http-request`
// constructs the complete absolute endpoint URL and sealed Bearer headers, and
// retries once on 401 when the rejected token came from cache.
export const copilotAuthenticateRequestStage = defineStep({
  name: 'copilot:authenticate-request',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
    },
    provides: {
      'copilot.auth': required<CopilotTokenEntry>(),
    },
  },
  response: {
    needs: {
      response: required<Result<OperationOk<unknown>, OperationError<unknown>>>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<never>>>(),
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return { response: abortedError(scope.signal) };
    }

    const config = parseCopilotConfigFromSnapshot(req.upstream);
    const auth: CopilotAuth = {
      id: req.upstream.id,
      version: req.upstream.version,
      githubHost: config.githubHost,
      githubToken: config.githubToken,
    };
    const fetcher = scope.services.http.fetcher(req.upstream);
    const detach: OAuthDetach = worker => {
      scope.detach(() => worker());
    };

    const firstAuth = await resolveCopilotToken(
      auth,
      fetcher,
      scope.services.repo,
      scope.signal,
      { detach, log: scope.log },
    );
    if (!firstAuth.ok) {
      return { response: firstAuth };
    }

    const firstCall = scope.next({
      ...req,
      'copilot.auth': firstAuth.value.token,
    });
    const firstRes = await firstCall;

    if (!isUnauthorizedOperationResponse(firstRes.response) || firstAuth.value.freshlyMinted) {
      return firstRes;
    }

    scope.cancel(firstCall);
    if (scope.signal.aborted) {
      return { response: abortedError(scope.signal) };
    }

    await invalidateCopilotToken(auth.id, firstAuth.value.token.token, scope.services.repo);
    if (scope.signal.aborted) {
      return { response: abortedError(scope.signal) };
    }

    const retryAuth = await resolveCopilotToken(
      auth,
      fetcher,
      scope.services.repo,
      scope.signal,
      { detach, log: scope.log },
    );
    if (!retryAuth.ok) {
      return { response: retryAuth };
    }

    return await scope.next({
      ...req,
      'copilot.auth': retryAuth.value.token,
    });
  },
});
