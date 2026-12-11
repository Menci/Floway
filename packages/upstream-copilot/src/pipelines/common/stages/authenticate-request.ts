import type { CopilotTokenEntry } from '../../../state.ts';
import { parseCopilotSnapshotAuth, resolveCopilotToken } from '../lib/auth.ts';
import {
  defineStep,
  required,
  service,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OperationError,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

// Mounts before `build-http-request`, protocol response decoding, and passive
// quota capture: resolves a Copilot session token through the raw per-upstream
// fetcher, returns typed `OperationErrorResponse` directly on token-exchange
// failure, and supplies `copilot.auth` so `build-http-request` constructs the
// complete absolute endpoint URL and sealed Bearer headers.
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
  shortCircuit: {
    response: required<Err<OperationError<never>>>(),
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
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
      return tokenResult.error;
    }

    return await scope.next({
      ...req,
      'copilot.auth': tokenResult.value,
    });
  },
});
