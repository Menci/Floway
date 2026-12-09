import { gatewayHttpSpaces } from '../../../../common/space.ts';
import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  persistCompactionOutput,
  prepareSessionInput,
} from '../../lib/session.ts';
import { err, required } from '@floway-dev/pipeline';
import { upstreamOk } from '@floway-dev/upstream';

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
    response: required,
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, undefined);
    if (!prepared.ok) {
      return {
        response: err(prepared.error),
      };
    }

    const res = await scope.next({
      ...req,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const { head, value, usageModelKey } = res.response.value;
    const persisted = await persistCompactionOutput(
      prepared.prepared.store,
      value,
      createOpenAIResponsesResponseId(),
    );
    return {
      ...res,
      response: upstreamOk(head, persisted, usageModelKey),
    };
  },
});
