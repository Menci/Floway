import type { CopilotTokenEntry } from '../../../state.ts';
import { parseCopilotSnapshotAuth, resolveCopilotToken } from '../lib/auth.ts';
import {
  defineSpace,
  defineStep,
  required,
  service,
  type Err,
} from '@floway-dev/pipeline';
import type {
  OperationError,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const copilotAuthSpace = defineSpace<{
  'copilot.auth': CopilotTokenEntry;
}>();

// Mounts before `build-http-request`, protocol response decoding, and passive
// quota capture: resolves a Copilot session token through the raw per-upstream
// fetcher, short-circuits with a typed `OperationError` directly on
// token-exchange failure, and supplies `copilot.auth` so `build-http-request`
// constructs the complete absolute endpoint URL and sealed Bearer headers.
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
      return { response: tokenResult };
    }

    return await scope.next({
      ...req,
      'copilot.auth': tokenResult.value,
    });
  },
});
