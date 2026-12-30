import { rewriteOpenAIResponsesInboundUsageEvent } from '../lib/usage.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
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

    const declaredExclusive = req.model.options.usageCachedTokensAccounting === 'exclusive';
    const reasoningAccounting = req.model.options.usageReasoningTokensAccounting;
    const identity = `${req.upstream.id}/${req.model.id}`;
    const { head, body: stream } = res.response.value;

    const wrappedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
        const reader = producer.open(stream);
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              return;
            }
            const normalized = rewriteOpenAIResponsesInboundUsageEvent(
              item.value,
              { declaredExclusive, reasoningAccounting, identity },
            );
            yield normalized === item.value ? item : ok(normalized);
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
