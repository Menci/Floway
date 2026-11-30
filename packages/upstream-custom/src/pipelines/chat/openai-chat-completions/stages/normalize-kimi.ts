import { openaiChatCompletionsSpace } from '../lib/facts.ts';
import { required, transform, type ManagedStream, type ProducerScope, type Result } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type {
  ProtocolStreamError,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamServices,
} from '@floway-dev/upstream';

const { defineStage } = openaiChatCompletionsSpace;

// https://platform.kimi.com/docs/api/chat
export const normalizeKimi = defineStage({
  name: 'custom.openaiChatCompletions.normalizeKimi',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      consumes: [],
    },
  },
  execute: transform(scope => {
    let active = false;
    return {
      request: facts => {
        active = facts.model.enabledFlags.includes('vendor-kimi');
        return facts;
      },
      response: back => {
        if (!active || back.outcome.kind !== 'stream') return back;
        const stream = scope.wrapStream(back.outcome.stream, normalizeKimiStream);
        return { ...back, outcome: { ...back.outcome, stream } };
      },
    };
  }),
});

type KimiUsage = NonNullable<OpenAIChatCompletionsStreamEvent['usage']> & {
  cached_tokens?: unknown;
};

const normalizeKimiEvent = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  const usage: KimiUsage | null | undefined = chunk.usage;
  if (!isJsonObject(usage)) return chunk;
  const cached: unknown = usage.cached_tokens;
  if (typeof cached !== 'number' || !Number.isFinite(cached)) return chunk;
  const { cached_tokens: _cached, ...updated } = usage;
  const details = updated.prompt_tokens_details;
  updated.prompt_tokens_details = { ...(isJsonObject(details) ? details : {}), cached_tokens: cached };
  return { ...chunk, usage: updated };
};

const normalizeKimiStream = async function* (
  source: ManagedStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>,
  producer: ProducerScope<UpstreamServices>,
): AsyncGenerator<Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>, void, unknown> {
  for await (const item of producer.read(source)) {
    if (!item.ok) {
      yield item;
      return;
    }
    const value = normalizeKimiEvent(item.value);
    yield value === item.value ? item : { ok: true, value };
  }
};
