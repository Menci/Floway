import { copilotFactsFor } from '../../../common/facts.ts';
import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamOutcome } from '@floway-dev/upstream';

// Copilot can stream whitespace-only arguments until the token limit.
// https://github.com/caozhiyuan/copilot-api/commit/4c0d775e1dc6b8648c7ad5f21fb783fc3246facf
const exceeded = (chunk: OpenAIChatCompletionsStreamEvent, whitespaceByCall: Map<string, number>): boolean => {
  if (!Array.isArray(chunk.choices)) return false;
  for (const choice of chunk.choices) {
    for (const call of choice.delta.tool_calls ?? []) {
      const args = call.function?.arguments;
      if (!args) continue;
      const key = `${choice.index}:${call.index}`;
      const check = checkWhitespaceOverflow(args, whitespaceByCall.get(key) ?? 0);
      if (check.exceeded) return true;
      whitespaceByCall.set(key, check.count);
    }
  }
  return false;
};

const space = copilotFactsFor<'openaiChatCompletions'>();

export const guardToolArgumentWhitespace = space.defineStage({
  name: 'copilot.openaiChatCompletions.guardToolArgumentWhitespace',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const back = await scope.next(facts);
    const { outcome } = back;
    if (outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      const whitespaceByCall = new Map<string, number>();
      const cursor = producer.read(source);
      for await (const item of cursor) {
        if (!item.ok) {
          yield item;
          return;
        }
        if (exceeded(item.value, whitespaceByCall)) {
          yield {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error('Copilot tool call arguments contained excessive consecutive whitespace, indicating a degenerate response.'),
            },
          } as const;
          cursor.discard();
          return;
        }
        yield item;
      }
    });
    return { ...back, outcome: { kind: 'stream', stream } };
  },
});
