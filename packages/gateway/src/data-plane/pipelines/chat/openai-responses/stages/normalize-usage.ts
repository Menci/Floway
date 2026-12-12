import { rewriteOpenAIResponsesInboundUsageEvent } from '../lib/usage.ts';
import {
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const normalizeOpenAIResponsesUsageStage = defineStep({
  name: 'gateway:openai-responses:normalize-usage',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const declaredExclusive = hasFlag(req.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;
    const { head, body: stream } = res.response.value;

    const wrappedStream = transformStream(scope, stream, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              return;
            }
            const normalized = rewriteOpenAIResponsesInboundUsageEvent(
              item.value,
              declaredExclusive,
              identity,
            );
            yield normalized === item.value ? item : ok(normalized);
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
