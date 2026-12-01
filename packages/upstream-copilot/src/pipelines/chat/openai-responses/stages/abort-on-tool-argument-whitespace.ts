import { copilotOperationFacts } from '../../../common/facts.ts';
import { checkWhitespaceOverflow } from '../../../common/lib/whitespace-overflow.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIResponsesSseFailureEvent, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const ABORT_MESSAGE = 'Tool call arguments contained excessive whitespace, indicating a degenerate response.';

const isArgumentsDelta = (
  event: OpenAIResponsesStreamEventEx,
): event is OpenAIResponsesStreamEventEx & {
  type: 'response.function_call_arguments.delta';
  output_index: number;
  delta: string;
} => event.type === 'response.function_call_arguments.delta';

/**
 * Guard Copilot's OpenAI Responses stream against degenerate function-call
 * argument deltas emitting only consecutive whitespace (`\r`, `\n`, `\t`).
 *
 * When local failure is decided on an `Ok` frame, yield the terminal `Err`
 * first and discard the remaining source stream only after `yield` resumes.
 * On a received upstream `Err`, yield it and return normally without calling
 * `discard`.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/4c0d775e1dc6b8648c7ad5f21fb783fc3246facf
 * - https://github.com/caozhiyuan/copilot-api/commit/3cdc32c0811469da9eebec5ca3892caf068df542
 */
export const abortOnResponsesToolArgumentWhitespaceStage = copilotOperationFacts<'openaiResponses'>().defineStage({
  name: 'copilot:openai-responses:abort-on-tool-argument-whitespace',
  through: {
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream') return back;

    const wrappedStream = scope.wrapStream(
      back.outcome.stream,
      async function* (inner, producer) {
        const cursor = producer.read(inner);
        const whitespaceByIndex = new Map<number, number>();

        for await (const frame of cursor) {
          if (!frame.ok) {
            yield frame;
            return;
          }
          if (!isArgumentsDelta(frame.value)) {
            yield frame;
            continue;
          }

          const current = whitespaceByIndex.get(frame.value.output_index) ?? 0;
          const { count, exceeded } = checkWhitespaceOverflow(frame.value.delta, current);
          whitespaceByIndex.set(frame.value.output_index, count);

          if (exceeded) {
            producer.log.warn('Copilot: infinite whitespace detected in OpenAI Responses function call arguments, terminating stream');
            const failureEvent: OpenAIResponsesSseFailureEvent = {
              notification: {
                type: 'error',
                message: ABORT_MESSAGE,
                code: 'api_error',
              },
            };
            yield {
              ok: false as const,
              error: {
                kind: 'protocol' as const,
                cause: new Error(ABORT_MESSAGE),
                event: failureEvent,
                eventName: 'error',
              },
            };
            cursor.discard();
            return;
          }

          yield frame;
        }
      },
    );

    return {
      ...back,
      outcome: { kind: 'stream', stream: wrappedStream },
    };
  },
});
