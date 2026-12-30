import type { CanonicalOpenAIResponsesPayload } from './index.ts';
import type { MaybeRaw, TextValue } from '@floway-dev/json-shared';

// Official response from `POST /v1/responses/input_tokens`.
// https://github.com/openai/openai-node/blob/096a624208e32de2225483617753695bb11c5768/src/resources/responses/input-tokens.ts#L39-L43
export interface OpenAIResponsesInputTokensResult {
  object: 'response.input_tokens';
  input_tokens: MaybeRaw<number>;
  [key: string]: unknown;
}

export interface OpenAIResponsesInputTokensResultEx extends Omit<OpenAIResponsesInputTokensResult, 'object' | 'input_tokens'> {
  object?: string;
  input_tokens?: MaybeRaw<number>;
}

// Project a wider Responses generate payload (such as cross-protocol
// translation output) to the fields accepted by `POST /v1/responses/input_tokens`
// so generate-only parameters (`stream`, `store`, `max_output_tokens`,
// `temperature`, etc.) do not leak onto the token-counting wire.
// `model` is attached by the upstream at serialization time.
// https://github.com/openai/openai-node/blob/096a624208e32de2225483617753695bb11c5768/src/resources/responses/input-tokens.ts#L45-L144
export const toOpenAIResponsesInputTokensPayloadShape = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
): CanonicalOpenAIResponsesPayload<TText> => ({
  input: payload.input,
  ...(payload.conversation !== undefined ? { conversation: payload.conversation } : {}),
  ...(payload.instructions !== undefined ? { instructions: payload.instructions } : {}),
  ...(payload.parallel_tool_calls !== undefined ? { parallel_tool_calls: payload.parallel_tool_calls } : {}),
  ...(payload.personality !== undefined ? { personality: payload.personality } : {}),
  ...(payload.previous_response_id !== undefined ? { previous_response_id: payload.previous_response_id } : {}),
  ...(payload.reasoning !== undefined ? { reasoning: payload.reasoning } : {}),
  ...(payload.text !== undefined ? { text: payload.text } : {}),
  ...(payload.tool_choice !== undefined ? { tool_choice: payload.tool_choice } : {}),
  ...(payload.tools !== undefined ? { tools: payload.tools } : {}),
  ...(payload.truncation !== undefined ? { truncation: payload.truncation } : {}),
});
