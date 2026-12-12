import {
  createCustomToolStreamRestorer,
  rewriteCustomToolShimPayload,
} from '../lib/custom-tool-shim.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Lowers `type: "custom"` tool declarations, selectors, and history onto
// single-string `{ input: string }` `function` tools in target for native
// OpenAI Responses targets with `openai-responses-custom-tool-shim` enabled,
// then restores native `custom_tool_call` stream events and echoed declarations.
export const shimOpenAIResponsesCustomToolStage = defineStep({
  name: 'gateway:openai-responses:shim-custom-tool',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    const rewritten = rewriteCustomToolShimPayload(req.payload, req.model);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return { response: rewritten.error };
    }

    const res = await scope.next({
      ...req,
      payload: rewritten.payload,
    });
    if (!res.response.ok) return res;

    const { head, body: stream } = res.response.value;
    const restoreEvent = createCustomToolStreamRestorer(rewritten.plan);
    const wrappedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
        const reader = producer.open(stream);
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              return;
            }
            for (const event of restoreEvent(item.value)) {
              yield event === item.value ? item : ok(event);
            }
          }
        } finally {
          reader.discard();
        }
      })(), { moveResources: [stream] });

    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
