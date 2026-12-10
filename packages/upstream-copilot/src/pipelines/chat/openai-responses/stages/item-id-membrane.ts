import {
  createStreamItemIdState,
  normalizeCompactionResult,
  normalizeStreamEvent,
  restoreInputItemIds,
} from '../lib/item-id-membrane.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  UPSTREAM_OPS,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const copilotOpenAIResponsesItemIdMembraneStage = defineStep({
  name: `copilot:${UPSTREAM_OPS.openaiResponses.slug}:apply-item-id-membrane`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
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

export const copilotOpenAIResponsesCompactItemIdMembraneStage = defineStep({
  name: `copilot:${UPSTREAM_OPS.openaiResponsesCompact.slug}:apply-item-id-membrane`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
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
