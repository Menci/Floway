import { resolveCopilotToken } from '../../../auth.ts';
import { copilotBaseSpace, parseCopilotSnapshotAuth } from '../../space.ts';
import { err, required } from '@floway-dev/pipeline';

export const authenticateRequestStage = copilotBaseSpace.stage.step({
  name: 'copilot:authenticate-request',
  request: {
    needs: { upstream: required },
    provides: {
      'copilot.token': required,
      'copilot.baseUrl': required,
    },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const auth = parseCopilotSnapshotAuth(req.upstream);
    const tokenResult = await resolveCopilotToken(
      auth,
      scope.services.fetcher(req.upstream),
      scope.services.repo,
      scope.signal,
    );
    if (!tokenResult.ok) {
      return {
        'http.head': null,
        response: err(tokenResult.error),
      };
    }

    return await scope.next({
      ...req,
      'copilot.token': tokenResult.value.token,
      'copilot.baseUrl': tokenResult.value.baseUrl,
    });
  },
});
