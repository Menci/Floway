import { gatewayCoreSpaces } from '../../../common/index.ts';
import { normalizeOpenAIChatUsageObject } from '../lib/usage.ts';
import {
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
  upstreamOk,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

// Runs in egress below metering and above `shape-egress` so billing,
// translation, and client egress all observe canonical OpenAI usage chunks.
export const normalizeOpenAIChatCompletionsUsageStage = gatewayCoreSpaces.openaiChatCompletions.stage.step({
  name: 'gateway:openai-chat-completions:normalize-usage',
  request: {
    needs: {
      upstream: required,
      model: required,
    },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const declaredExclusive = hasFlag(req.model.enabledFlags, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;

    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const { head, value, usageModelKey } = res.response.value;
    const wrapped = transformStream(scope, value, (reader, producer) => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>> {
      try {
        for await (const item of reader) {
          if (producer.disposeSignal.aborted) return;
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
      response: upstreamOk(head, wrapped, usageModelKey),
    };
  },
});
