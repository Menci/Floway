import {
  createStreamItemIdState,
  normalizeCompactionResult,
  normalizeStreamEvent,
  restoreInputItemIds,
} from '../lib/item-id-membrane.ts';
import {
  carryResources,
  ok,
  required,
  transformStream,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const copilotOpenAIResponsesItemIdMembraneStage: Step<
  UpstreamRequest<'openaiResponses'>,
  UpstreamResponse<'openaiResponses'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'copilot:openai-responses:item-id-membrane',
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
  execute: async (req, scope) => {
    const res = await scope.next({
      ...req,
      payload: restoreInputItemIds(req.payload),
    });
    if (!res.response.ok) return res;

    const normalized = transformStream(scope, res.response.value, reader => (async function* () {
      const itemIdState = createStreamItemIdState();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          yield ok(normalizeStreamEvent(item.value, itemIdState));
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: carryResources(ok(normalized), normalized),
    };
  },
});

export const copilotOpenAIResponsesCompactItemIdMembraneStage: Step<
  UpstreamRequest<'openaiResponsesCompact'>,
  UpstreamResponse<'openaiResponsesCompact'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponsesCompact.stage.step({
  name: 'copilot:openai-responses-compact:item-id-membrane',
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
  execute: async (req, scope) => {
    const res = await scope.next({
      ...req,
      payload: restoreInputItemIds(req.payload),
    });
    if (!res.response.ok) return res;

    return {
      ...res,
      response: ok(normalizeCompactionResult(res.response.value)),
    };
  },
});
