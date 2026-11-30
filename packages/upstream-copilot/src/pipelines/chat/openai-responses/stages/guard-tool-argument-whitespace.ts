import { copilotFactsFor } from '../../../common/facts.ts';
import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

// Guard each function call's argument stream independently.
// https://github.com/caozhiyuan/copilot-api/commit/3cdc32c0811469da9eebec5ca3892caf068df542
const space = copilotFactsFor<'openaiResponses'>();

export const guardToolArgumentWhitespace = space.defineStage({
  name: 'copilot.openaiResponses.guardToolArgumentWhitespace',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const back = await scope.next(facts);
    const { outcome } = back;
    if (outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      const whitespaceByIndex = new Map<number, number>();
      const cursor = producer.read(source);
      for await (const item of cursor) {
        if (!item.ok) {
          yield item;
          return;
        }
        if (item.value.type === 'response.function_call_arguments.delta') {
          const { delta, output_index: index } = item.value;
          const check = checkWhitespaceOverflow(delta, whitespaceByIndex.get(index) ?? 0);
          if (check.exceeded) {
            producer.log.withField('outputIndex', index).warn('Copilot OpenAI Responses emitted excessive whitespace in function call arguments');
            yield {
              ok: false,
              error: {
                kind: 'protocol',
                cause: new Error('Tool call arguments contained excessive whitespace, indicating a degenerate response.'),
              },
            } as const;
            cursor.discard();
            return;
          }
          whitespaceByIndex.set(index, check.count);
        }
        yield item;
      }
    });
    return { ...back, outcome: { kind: 'stream', stream } };
  },
});
