import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import {
  carryResources,
  ok,
  required,
  transformStream,
  type Step,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const WHITESPACE_ABORT_MESSAGE = 'Tool call arguments contained excessive whitespace, indicating a degenerate response.';

const whitespaceAbortErrorEvent = (): OpenAIResponsesStreamEventEx => ({
  type: 'error',
  message: WHITESPACE_ABORT_MESSAGE,
  code: 'api_error',
});

export const copilotOpenAIResponsesGuardWhitespaceStage: Step<
  UpstreamRequest<'openaiResponses'>,
  UpstreamResponse<'openaiResponses'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'copilot:openai-responses:guard-whitespace',
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const guarded = transformStream(scope, res.response.value, (reader, producer) => (async function* () {
      const whitespaceByOutputIndex = new Map<number, number>();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const event = item.value;
          if (event.type === 'response.function_call_arguments.delta') {
            const current = whitespaceByOutputIndex.get(event.output_index) ?? 0;
            const { count, exceeded } = checkWhitespaceOverflow(event.delta, current);
            whitespaceByOutputIndex.set(event.output_index, count);
            if (exceeded) {
              producer.log.warn('Copilot: infinite whitespace detected in OpenAI Responses function call arguments, aborting stream');
              yield ok(whitespaceAbortErrorEvent());
              reader.discard();
              return;
            }
          }
          yield item;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: carryResources(ok(guarded), guarded),
    };
  },
});
