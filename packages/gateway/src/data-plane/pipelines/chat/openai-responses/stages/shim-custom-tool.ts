import {
  createCustomToolStreamRestorer,
  rewriteCustomToolShimPayload,
} from '../lib/custom-tool-shim.ts';
import {
  carryResources,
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
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamStreamError,
} from '@floway-dev/upstream';

// Lowers `type: "custom"` tool declarations, selectors, and history onto
// single-string `{ input: string }` `function` tools across the hosted-tools
// loop for native OpenAI Responses targets with
// `openai-responses-custom-tool-shim` enabled, then restores native
// `custom_tool_call` stream events and echoed declarations on egress.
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
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
  },
  execute: async (req, scope) => {
    const rewritten = rewriteCustomToolShimPayload(req.payload, req.model);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return rewritten.outcome;
    }

    const res = await scope.next({
      ...req,
      payload: rewritten.payload,
    });
    if (!res.response.ok) return res;

    const stream = res.response.value;
    const restoreEvent = createCustomToolStreamRestorer(rewritten.plan);
    const wrappedStream = transformStream(scope, stream, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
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
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
