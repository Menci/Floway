import { gatewayHttpSpaces } from '../../../../common/space.ts';
import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  persistCompactionOutput,
  prepareSessionInput,
} from '../../lib/session.ts';
import { ok, required } from '@floway-dev/pipeline';

export const openaiResponsesCompactSessionStage = gatewayHttpSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:manage-session',
  request: {
    needs: {
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    'outbound.http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, undefined);
    if (!prepared.ok) {
      return prepared.outcome;
    }

    const res = await scope.next({
      ...req,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const persisted = await persistCompactionOutput(
      prepared.prepared.store,
      res.response.value,
      createOpenAIResponsesResponseId(),
    );
    return {
      ...res,
      response: ok(persisted),
    };
  },
});
