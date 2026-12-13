import {
  createClientEventRestorer,
  rewriteCollaborationShimPayload,
} from '../lib/collaboration-shim.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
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

// Rewrites the reserved `collaboration` namespace to an ordinary upstream
// namespace for plaintext execution and restores client identities on egress.
// Encrypted collaboration history rejects fail-closed on ingress with a
// failover-eligible 400 error so failover can try a non-shimmed candidate or
// return HTTP 400 when all candidates reject.
// https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/tools/router.rs#L31-L55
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
    const rewritten = rewriteCollaborationShimPayload(req.payload, req.model.options);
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
