import { copilotFactsFor } from '../../../common/facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Derive Copilot's `x-initiator` header on OpenAI Chat Completions from the
 * last wire message's role (`assistant` or `tool` -> `agent`, otherwise `user`).
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/services/copilot/create-chat-completions.ts#L28-L49
 */
const shapeSetInitiatorHeader = (payload: OpenAIChatCompletionsPayloadEx, headers: HttpHeaders): HttpHeaders => {
  const role = payload.messages.at(-1)?.role;
  return setHeader(headers, 'x-initiator', role === 'assistant' || role === 'tool' ? 'agent' : 'user');
};

const space = copilotFactsFor<'openaiChatCompletions'>();

export const setInitiatorHeader = space.defineStage({
  name: 'copilot.openaiChatCompletions.setInitiatorHeader',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        'http.headers': required<HttpHeaders>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const headers = shapeSetInitiatorHeader(facts.payload, facts['http.headers']);
    return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
  },
});
