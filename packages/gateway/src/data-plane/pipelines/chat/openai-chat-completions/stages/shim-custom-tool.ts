import { openaiChatCompletionsInputError } from '../lib/encode-http.ts';
import {
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  createOpenAIChatCompletionsCustomToolStreamRestorer,
  lowerOpenAIChatCompletionsCustomTools,
} from '@floway-dev/translate/lowering';
import {
  hasFlag,
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Lowers `type: "custom"` tool declarations, selectors, and assistant history
// calls onto single-string `{ input: string }` `function` tools in target when
// `custom-tool-shim` is enabled, then restores native `type: "custom"` tool
// call deltas on egress.
export const shimOpenAIChatCompletionsCustomToolStage = defineStep({
  name: 'gateway:openai-chat-completions:shim-custom-tool',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    provides: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
  },
  execute: async (req, scope) => {
    if (!hasFlag(req.model, 'custom-tool-shim')) return await scope.next(req);

    const rewritten = lowerOpenAIChatCompletionsCustomTools(req.payload);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: openaiChatCompletionsInputError({
          type: 'input-error',
          message: rewritten.message,
          param: rewritten.param,
        }),
      };
    }

    const res = await scope.next({
      ...req,
      payload: rewritten.payload,
    });
    if (!res.response.ok) return res;

    const { head, body: stream } = res.response.value;
    const restorer = createOpenAIChatCompletionsCustomToolStreamRestorer(rewritten.plan);
    const wrappedStream = transformStream(scope, stream, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>> {
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              return;
            }
            for (const event of restorer.push(item.value)) {
              yield event === item.value ? item : ok(event);
            }
          }
          for (const event of restorer.flush()) {
            yield ok(event);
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
