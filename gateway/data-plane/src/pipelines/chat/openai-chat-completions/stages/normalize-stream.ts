import {
  isZeroTotalOpenAIChatUsage,
  normalizeOpenAIChatUsageObject,
} from '../lib/usage.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Runs in target below metering so billing, translation, and client egress all
// observe canonical OpenAI usage chunks.
export const normalizeOpenAIChatCompletionsStreamStage = defineStep({
  name: 'gateway:openai-chat-completions:normalize-stream',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
  },
  execute: async (req, scope) => {
    const declaredExclusive = req.model.options.usageCachedTokensAccounting === 'exclusive';
    const reasoningAccounting = req.model.options.usageReasoningTokensAccounting;
    const identity = `${req.upstream.id}/${req.model.id}`;

    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const wrapped = createStream(scope, producer => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>> {
      const reader = producer.open(body);
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (isOpenAIChatCompletionsErrorEvent(item.value)) {
            yield item;
            continue;
          }

          const chunk = item.value;
          const rawUsage = chunk.usage;
          if (rawUsage === undefined || rawUsage === null || typeof rawUsage !== 'object') {
            yield item;
            continue;
          }

          if (isZeroTotalOpenAIChatUsage(rawUsage)) {
            if (chunk.choices.length > 0) {
              const { usage: _stripped, ...withoutUsage } = chunk;
              yield ok(withoutUsage);
            }
            continue;
          }

          const normalizedUsage = normalizeOpenAIChatUsageObject(rawUsage, {
            declaredExclusive,
            reasoningAccounting,
            identity,
          });

          if (chunk.choices.length > 0) {
            const { usage: _stripped, ...withoutUsage } = chunk;
            yield ok(withoutUsage);
            yield ok({ ...withoutUsage, choices: [], usage: normalizedUsage });
          } else if (normalizedUsage !== rawUsage) {
            yield ok({ ...chunk, usage: normalizedUsage });
          } else {
            yield item;
          }
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [body] });

    return {
      ...res,
      response: operationOk(head, wrapped),
    };
  },
});
