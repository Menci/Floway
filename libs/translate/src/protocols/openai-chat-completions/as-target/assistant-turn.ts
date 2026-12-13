import type { LazyRestoreSchema, ReferenceState, ReferenceStateLeaves, ReferenceableValue, TextRule } from '../../../round-trip/reference/types.ts';
import type { TextValue } from '@floway-dev/protocols/common';
import { toOpenAIChatCompletionsInputAssistantMessage, type OpenAIChatCompletionsAssistantOutputMessageEx, type OpenAIChatCompletionsAssistantMessageEx } from '@floway-dev/protocols/openai-chat-completions';

type OpenAIChatCompletionsAssistantRule = {
  content: TextRule | [{ text: TextRule; refusal: TextRule }];
  refusal: TextRule;
  reasoning: TextRule;
  reasoning_text: TextRule;
  reasoning_content: TextRule;
  function_call: { arguments: TextRule };
  tool_calls: [{ function: { arguments: TextRule }; custom: { input: TextRule } }];
};

export const openaiChatCompletionsLazyRestoreSchema: LazyRestoreSchema = {
  fields: {
    content: {
      text: true,
      items: { fields: { text: true, refusal: true } },
    },
    refusal: true,
    reasoning: true,
    reasoning_text: true,
    reasoning_content: true,
    tool_calls: {
      items: {
        fields: {
          custom: { fields: { input: true } },
        },
      },
    },
  },
};

export type OpenAIChatCompletionsReferenceableInputAssistantTurn<Reference> = ReferenceableValue<OpenAIChatCompletionsAssistantMessageEx, OpenAIChatCompletionsAssistantRule, Reference>;
export type OpenAIChatCompletionsOutputAssistantTurn = OpenAIChatCompletionsAssistantOutputMessageEx;
export type OpenAIChatCompletionsInputAssistantTurn<TText extends TextValue = string> = OpenAIChatCompletionsAssistantMessageEx<TText>;
export type OpenAIChatCompletionsInputAssistantTurnState<States extends ReferenceStateLeaves> = ReferenceState<OpenAIChatCompletionsInputAssistantTurn, OpenAIChatCompletionsAssistantRule, States>;
export type OpenAIChatCompletionsOutputAssistantTurnState<States extends ReferenceStateLeaves> = ReferenceState<OpenAIChatCompletionsOutputAssistantTurn, OpenAIChatCompletionsAssistantRule, States>;

export const toOpenAIChatCompletionsInputAssistantTurn = <States extends ReferenceStateLeaves>(
  outputTurn: OpenAIChatCompletionsOutputAssistantTurn,
  outputState: OpenAIChatCompletionsOutputAssistantTurnState<States>,
): { turn: OpenAIChatCompletionsInputAssistantTurn; state: OpenAIChatCompletionsInputAssistantTurnState<States> } => ({
  turn: toOpenAIChatCompletionsInputAssistantMessage(outputTurn),
  state: Object.assign({}, outputState),
});
