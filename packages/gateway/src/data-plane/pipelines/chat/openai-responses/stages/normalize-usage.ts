import { rewriteOpenAIResponsesInboundUsageEvent } from '../lib/usage.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type UpstreamModel,
  type ProtocolOperationError,
  type ProtocolResponse,
  type UpstreamSnapshot,
  type OperationStreamError,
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
    needs: {
      response: required<Result<ProtocolResponse<'openaiResponses'>, ProtocolOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<ProtocolResponse<'openaiResponses'>, ProtocolOperationError<'openaiResponses'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const declaredExclusive = hasFlag(req.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;
    const stream = res.response.value;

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
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
