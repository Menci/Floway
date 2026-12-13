import { setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsMessageEx } from '@floway-dev/protocols/openai-chat-completions';

// Copilot's `/chat/completions` requires `copilot-vision-request: true` when
// any `image_url` part is present, and distinguishes agent-driven turns
// (`assistant` / `tool`) from user-driven turns via `x-initiator`.
// https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/services/copilot/create-chat-completions.ts#L28-L49
export const deriveOpenAIChatCompletionsWireHeaders = (
  messages: readonly OpenAIChatCompletionsMessageEx<TextValue>[],
): HttpHeaders => {
  const lastMessage = messages.at(-1);
  const agentInitiated = lastMessage?.role === 'assistant' || lastMessage?.role === 'tool';
  let headers: HttpHeaders = [['x-initiator', agentInitiated ? 'agent' : 'user']];

  const hasImage = messages.some(
    message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'),
  );
  if (hasImage) {
    headers = setHeader(headers, 'copilot-vision-request', 'true');
  }
  return headers;
};
