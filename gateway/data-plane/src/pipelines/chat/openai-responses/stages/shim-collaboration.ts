import {
  createClientEventRestorer,
  rewriteCollaborationShimPayload,
} from '../lib/collaboration-shim.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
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

// Sits before `routeOpenAIResponsesTargetStage` so both native Responses and
// cross-protocol translated streams receive Codex's explicit plaintext marker
// (`encrypted_function_args: []`). Non-Responses targets cannot execute OpenAI's
// encrypted `collaboration` protocol and `@floway-dev/translate` omits that
// marker, which causes Codex to treat translated message calls as encrypted;
// translated targets therefore force the shim on even when
// `model.options.openaiResponsesCollaboration` is `'native'`.
// Encrypted collaboration history rejects fail-closed on ingress with a
// failover-eligible 400 error so failover can try a native Responses candidate
// or return HTTP 400 when all candidates reject.
// https://github.com/openai/codex/blob/57b32ed83238b3c8fdad56b4049dc4e7534ce341/codex-rs/core/src/tools/router.rs#L75-L92
export const shimOpenAIResponsesCollaborationStage = defineStep({
  name: 'gateway:openai-responses:shim-collaboration',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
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
    const targetApi = openaiResponsesTargetPicker.pick(req.model.endpoints);
    const rewritten = rewriteCollaborationShimPayload(req.payload, req.model, targetApi);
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
    const restoreEvent = createClientEventRestorer(rewritten.targetNamespace, rewritten.names);
    const wrappedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
        const reader = producer.open(stream);
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              return;
            }
            const restored = restoreEvent(item.value);
            yield restored === item.value ? item : ok(restored);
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
