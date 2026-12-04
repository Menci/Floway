import { defineCopilotOpFacts } from '../../../dispatch.ts';
import { required, setHeader } from '@floway-dev/pipeline';

const space = defineCopilotOpFacts<'openaiChatCompletions'>();

/**
 * Copilot's OpenAI Chat Completions endpoint requires the private
 * `copilot-vision-request: true` header before it accepts OpenAI-style
 * `image_url` content parts; without it images are silently dropped or
 * rejected.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/services/copilot/create-chat-completions.ts#L28-L49
 */
export const setVisionHeaderStage = space.defineStage({
  name: 'copilot:openai-chat-completions:set-vision-header',
  through: {
    request: {
      needs: { payload: required, 'copilot.headers': required },
      provides: { 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    const hasImage = facts.payload.messages.some(
      message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'),
    );
    if (!hasImage) return await scope.next(facts);

    return await scope.next({
      ...facts,
      'copilot.headers': setHeader(facts['copilot.headers'], 'copilot-vision-request', 'true'),
    });
  },
});
