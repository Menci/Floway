import type { AnthropicMessagesPayload } from './index.ts';
import type { MaybeRaw, TextValue } from '@floway-dev/json-shared';

// Official response from POST /v1/messages/count_tokens.
// https://platform.claude.com/docs/en/api/messages-count-tokens
export interface AnthropicMessagesCountTokensResult {
  input_tokens: MaybeRaw<number>;
  [key: string]: unknown;
}

// GitHub Copilot's translated /v1/messages/count_tokens endpoint returns
// `total_tokens` in place of Anthropic's `input_tokens`.
export interface AnthropicMessagesCountTokensResultEx extends Omit<AnthropicMessagesCountTokensResult, 'input_tokens'> {
  input_tokens?: MaybeRaw<number>;
  total_tokens?: MaybeRaw<number>;
}

// Project a wider Anthropic Messages generate payload (such as cross-protocol
// translation output) to the body fields accepted by
// `POST /v1/messages/count_tokens`, stripping generate-only parameters
// (`max_tokens`, `stream`, `temperature`, `top_p`, `top_k`, `stop_sequences`,
// `metadata`, `service_tier`, etc.) that Anthropic rejects with 400
// `Extra inputs are not permitted`. `model` is attached by the upstream at
// serialization time.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/resources/messages/messages.ts#L5056-L5254
// https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/resources/beta/messages/messages.ts#L7247-L7515
export const toAnthropicMessagesCountTokensPayloadShape = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
): AnthropicMessagesPayload<TText> => ({
  messages: payload.messages,
  ...(payload.cache_control !== undefined ? { cache_control: payload.cache_control } : {}),
  ...(payload.compaction !== undefined ? { compaction: payload.compaction } : {}),
  ...(payload.context_management !== undefined ? { context_management: payload.context_management } : {}),
  ...(payload.mcp_servers !== undefined ? { mcp_servers: payload.mcp_servers } : {}),
  ...(payload.output_config !== undefined ? { output_config: payload.output_config } : {}),
  ...(payload.output_format !== undefined ? { output_format: payload.output_format } : {}),
  ...(payload.speed !== undefined ? { speed: payload.speed } : {}),
  ...(payload.system !== undefined ? { system: payload.system } : {}),
  ...(payload.thinking !== undefined ? { thinking: payload.thinking } : {}),
  ...(payload.tool_choice !== undefined ? { tool_choice: payload.tool_choice } : {}),
  ...(payload.tools !== undefined ? { tools: payload.tools } : {}),
});
