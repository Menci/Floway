import { asJsonObject } from '../../../../../shared/json-helpers.ts';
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
  type OpenAIChatCompletionsStreamEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  hasFlag,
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
          const rawUsage = asJsonObject(chunk.usage);
          if (!rawUsage) {
            yield item;
            continue;
          }

          const normalizedUsage = normalizeOpenAIChatUsageObject(rawUsage, { declaredExclusive, identity });
          const typedUsage = normalizedUsage as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>;

          if (chunk.choices.length > 0) {
            const { usage: _stripped, ...withoutUsage } = chunk;
            yield ok(withoutUsage);
            yield ok({ ...withoutUsage, choices: [], usage: typedUsage });
          } else if (normalizedUsage !== rawUsage) {
            yield ok({ ...chunk, usage: typedUsage });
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
      response: ok(wrapped),
    };
  },
});
