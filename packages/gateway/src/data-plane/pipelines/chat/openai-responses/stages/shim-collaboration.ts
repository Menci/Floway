import { gatewayCoreSpaces } from '../../../common/space.ts';
import {
  createClientEventRestorer,
  rewriteCollaborationShimPayload,
} from '../lib/collaboration-shim.ts';
import { err, ok, required, transformStream, type Result } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { upstreamOk, type UpstreamStreamError } from '@floway-dev/upstream';

// Rewrites the reserved `collaboration` namespace to an ordinary upstream
// namespace for plaintext execution and restores client identities on egress.
// Encrypted collaboration history rejects fail-closed on ingress with a
// failover-eligible 400 error so failover can try a non-shimmed candidate or
// return HTTP 400 when all candidates reject.
// https://github.com/openai/codex/blob/c4f42d161ae44a8d696ee9fb595709661979d187/codex-rs/core/src/tools/router.rs#L31-L55
export const collaborationShimStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:shim-collaboration',
  request: {
    needs: {
      model: required,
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
    const rewritten = rewriteCollaborationShimPayload(req.payload, req.model);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: err(rewritten.error),
      };
    }

    const res = await scope.next({
      ...req,
      payload: rewritten.payload,
    });
    if (!res.response.ok) return res;

    const { head, value: stream, usageModelKey } = res.response.value;
    const restoreEvent = createClientEventRestorer(rewritten.targetNamespace, rewritten.names);
    const wrappedStream = transformStream(scope, stream, (reader, producer) =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        try {
          for await (const item of reader) {
            if (producer.disposeSignal.aborted) return;
            if (!item.ok) {
              yield item;
              while (!producer.disposeSignal.aborted && !(await reader.next()).done) {
                // Drain to native EOF so egress metering/performance settle cleanly.
              }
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
      response: upstreamOk(head, wrappedStream, usageModelKey),
    };
  },
});
