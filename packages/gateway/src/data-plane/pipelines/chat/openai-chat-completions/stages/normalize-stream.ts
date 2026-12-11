import { rewriteDeepSeekInboundDeltas } from '../lib/shape.ts';
import { normalizeOpenAIChatUsageObject } from '../lib/usage.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  hasFlag,
  type UpstreamModel,
  type ProtocolOperationError,
  type ProtocolResponse,
  type UpstreamSnapshot,
  type OperationStreamError,
} from '@floway-dev/upstream';

// Runs in target below metering so billing, translation, and client egress all
// observe normalized DeepSeek reasoning deltas and canonical OpenAI usage chunks.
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
      response: required<Result<ProtocolResponse<'openaiChatCompletions'>, ProtocolOperationError<'openaiChatCompletions'>>>(),
    },
    provides: {
      response: required<Result<ProtocolResponse<'openaiChatCompletions'>, ProtocolOperationError<'openaiChatCompletions'>>>(),
    },
  },
  execute: async (req, scope) => {
    const flags = req.model.enabledFlags;
    const isDeepSeek = hasFlag(flags, 'vendor-deepseek');
    const declaredExclusive = hasFlag(flags, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;

    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const wrapped = transformStream(scope, res.response.value, reader => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>> {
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

          const chunk = isDeepSeek ? rewriteDeepSeekInboundDeltas(item.value) : item.value;
          const rawUsage = chunk.usage;
          if (rawUsage === undefined || rawUsage === null || typeof rawUsage !== 'object') {
            yield chunk === item.value ? item : ok(chunk);
            continue;
          }

          const normalizedUsage = normalizeOpenAIChatUsageObject(rawUsage, { declaredExclusive, identity });

          if (chunk.choices.length > 0) {
            const { usage: _stripped, ...withoutUsage } = chunk;
            yield ok(withoutUsage);
            yield ok({ ...withoutUsage, choices: [], usage: normalizedUsage });
          } else if (normalizedUsage !== rawUsage) {
            yield ok({ ...chunk, usage: normalizedUsage });
          } else {
            yield chunk === item.value ? item : ok(chunk);
          }
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: carryResources(ok(wrapped), wrapped),
    };
  },
});
