import { openaiResponsesInputError } from '../lib/encode-http.ts';
import {
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  createOpenAIResponsesCustomToolStreamRestorer,
  lowerOpenAIResponsesCustomTools,
} from '@floway-dev/translate/lowering';
import {
  hasFlag,
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Lowers `type: "custom"` tool declarations, selectors, and history onto
// single-string `{ input: string }` `function` tools in target when
// `custom-tool-shim` is enabled, then restores native `custom_tool_call`
// stream events and echoed declarations on egress.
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
    if (!hasFlag(req.model, 'custom-tool-shim')) return await scope.next(req);

    const rewritten = lowerOpenAIResponsesCustomTools(req.payload);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: openaiResponsesInputError({ message: rewritten.message, param: rewritten.param }),
      };
    }

    const res = await scope.next({
      ...req,
      payload: rewritten.payload,
    });
    if (!res.response.ok) return res;

    const { head, body: stream } = res.response.value;
    const restoreEvent = createOpenAIResponsesCustomToolStreamRestorer(rewritten.plan);
    const wrappedStream = transformStream(scope, stream, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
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
      })());

    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
