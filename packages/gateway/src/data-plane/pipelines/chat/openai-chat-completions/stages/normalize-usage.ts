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
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
  type UpstreamSnapshot,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

// Runs in egress below metering and above `shape-egress` so billing,
// translation, and client egress all observe canonical OpenAI usage chunks.
export const normalizeOpenAIChatCompletionsUsageStage = defineStep({
  name: 'gateway:openai-chat-completions:normalize-usage',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
    },
  },
  execute: async (req, scope) => {
    const declaredExclusive = hasFlag(req.model.enabledFlags, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;

    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const wrapped = transformStream(scope, res.response.value, reader => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>> {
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

          const normalizedUsage = normalizeOpenAIChatUsageObject(rawUsage, { declaredExclusive, identity });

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
    })());

    return {
      ...res,
      response: carryResources(ok(wrapped), wrapped),
    };
  },
});
