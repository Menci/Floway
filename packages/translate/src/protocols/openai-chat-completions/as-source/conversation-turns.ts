import type { OpenAIChatCompletionsAssistantMessage, OpenAIChatCompletionsAssistantMessageEx, OpenAIChatCompletionsMessage } from '@floway-dev/protocols/openai-chat-completions';

export type OpenAIChatCompletionsConversationMessage = OpenAIChatCompletionsMessage | OpenAIChatCompletionsAssistantMessageEx;
export type OpenAIChatCompletionsConversationTurn =
  | { role: 'assistant'; items: [OpenAIChatCompletionsAssistantMessage | OpenAIChatCompletionsAssistantMessageEx] }
  | { role: 'client'; items: Exclude<OpenAIChatCompletionsMessage, { role: 'assistant' }>[] };
// Each assistant message forms its own turn; adjacent non-assistant messages form one client turn.
export const partitionOpenAIChatCompletionsTurns = (messages: readonly OpenAIChatCompletionsConversationMessage[]): OpenAIChatCompletionsConversationTurn[] => {
  const turns: OpenAIChatCompletionsConversationTurn[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      turns.push({ role: 'assistant', items: [message] });
      continue;
    }
    const previous = turns.at(-1);
    if (previous?.role === 'client') previous.items.push(message);
    else turns.push({ role: 'client', items: [message] });
  }
  return turns;
};
