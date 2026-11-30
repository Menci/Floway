import { copilotFactsFor } from '../../../common/facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Copilot's OpenAI Chat Completions endpoint requires `copilot-vision-request: true`
 * before it accepts `image_url` content parts.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/services/copilot/create-chat-completions.ts#L28-L49
 */
const shapeSetVisionHeader = (payload: OpenAIChatCompletionsPayloadEx, headers: HttpHeaders): HttpHeaders =>
  payload.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'))
    ? setHeader(headers, 'copilot-vision-request', 'true')
    : headers;

const space = copilotFactsFor<'openaiChatCompletions'>();

export const setVisionHeader = space.defineStage({
  name: 'copilot.openaiChatCompletions.setVisionHeader',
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
    const headers = shapeSetVisionHeader(facts.payload, facts['http.headers']);
    return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
  },
});
