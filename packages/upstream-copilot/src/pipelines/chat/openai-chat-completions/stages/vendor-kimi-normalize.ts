import { copilotFactsFor } from '../../../common/facts.ts';
import { readUsageNumber } from '../lib/read-usage-number.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

// Kimi normalization remaps flat `usage.cached_tokens` into `usage.prompt_tokens_details.cached_tokens`.
// https://platform.kimi.com/docs/api/chat
const rewriteInboundUsage = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  const usage = chunk.usage;
  if (!isJsonObject(usage)) return chunk;
  const cached = readUsageNumber(Reflect.get(usage, 'cached_tokens'));
  if (cached === undefined) return chunk;

  const next: NonNullable<OpenAIChatCompletionsStreamEvent['usage']> = { ...usage };
  Reflect.deleteProperty(next, 'cached_tokens');
  const details = isJsonObject(usage.prompt_tokens_details) ? { ...usage.prompt_tokens_details } : {};
  Reflect.set(details, 'cached_tokens', cached);
  Reflect.set(next, 'prompt_tokens_details', details);
  return { ...chunk, usage: next };
};

const space = copilotFactsFor<'openaiChatCompletions'>();

export const normalizeKimi = space.defineStage({
  name: 'copilot.openaiChatCompletions.normalizeKimi',
  through: {
    request: {
      needs: { model: required<UpstreamModelSnapshot>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const enabled = facts.model.enabledFlags.includes('vendor-kimi');
    const back = await scope.next(facts);
    const { outcome } = back;
    if (!enabled || outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      for await (const item of producer.read(source)) {
        if (!item.ok) {
          yield item;
          return;
        }
        yield { ok: true, value: rewriteInboundUsage(item.value) };
      }
    });
    return { ...back, outcome: { kind: 'stream', stream } };
  },
});
