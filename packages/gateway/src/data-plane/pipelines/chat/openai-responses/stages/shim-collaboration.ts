import {
  createClientEventRestorer,
  rewriteCollaborationShimPayload,
} from '../lib/collaboration-shim.ts';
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
    const rewritten = rewriteCollaborationShimPayload(req.payload, req.model);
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
    const restoreEvent = createClientEventRestorer(rewritten.targetNamespace, rewritten.names);
    const wrappedStream = transformStream(scope, stream, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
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
      })());

    return {
      ...res,
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
