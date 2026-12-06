import { defineCopilotOpSpace } from '../../../dispatch.ts';
import { checkWhitespaceOverflow } from '../../common/whitespace-overflow.ts';
import { ok, required, transformStream } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { streamOutcome } from '@floway-dev/upstream';

/**
 * Copilot has been observed to emit only whitespace (`\r`, `\n`, `\t`) inside
 * `response.function_call_arguments.delta` events until `max_tokens`, never
 * producing valid JSON arguments. Detect that pattern per function call output
 * index and abort the upstream stream before the client times out.
 *
 * Behaviour: when any single output index's argument deltas accumulate more
 * than `MAX_CONSECUTIVE_WHITESPACE` consecutive whitespace characters, emit an
 * OpenAI Responses `error` event, discard the upstream reader, and end the
 * stream. The OpenAI Responses source layer surfaces `error` events as a stream
 * failure.
 *
 * Lives at the Copilot provider boundary so other OpenAI-Responses-capable providers
 * are not slowed by per-delta whitespace inspection.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/4c0d775e1dc6b8648c7ad5f21fb783fc3246facf
 * - https://github.com/caozhiyuan/copilot-api/commit/3cdc32c0811469da9eebec5ca3892caf068df542
 */
const ABORT_MESSAGE = 'Tool call arguments contained excessive whitespace, indicating a degenerate response.';

const isArgumentsDelta = (
  event: OpenAIResponsesStreamEventEx,
): event is OpenAIResponsesStreamEventEx & { type: 'response.function_call_arguments.delta'; output_index: number; delta: string } =>
  event.type === 'response.function_call_arguments.delta';

const errorEvent = (): OpenAIResponsesStreamEventEx =>
  ({
    type: 'error',
    message: ABORT_MESSAGE,
    code: 'api_error',
  }) as OpenAIResponsesStreamEventEx;

const space = defineCopilotOpSpace<'openaiResponses'>();

export const abortOnToolArgumentWhitespaceStage = space.defineStage({
  name: 'copilot:openai-responses:abort-on-tool-argument-whitespace',
  through: {
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const stream = transformStream(scope, answer.outcome.stream, (reader, producer) => (async function* () {
      const whitespaceByIndex = new Map<number, number>();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const event = item.value;
          if (!isArgumentsDelta(event)) {
            yield item;
            continue;
          }

          const current = whitespaceByIndex.get(event.output_index) ?? 0;
          const { count, exceeded } = checkWhitespaceOverflow(event.delta, current);
          whitespaceByIndex.set(event.output_index, count);

          if (exceeded) {
            producer.services.log.warn('Copilot: infinite whitespace detected in OpenAI Responses function call arguments, aborting stream');
            yield ok(errorEvent());
            reader.discard();
            return;
          }

          yield item;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...answer,
      outcome: streamOutcome(stream),
    };
  },
});
