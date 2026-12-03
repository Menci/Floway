import type {
  AnthropicMessagesAssistantContentBlock,
  AnthropicMessagesContentBlockDeltaEvent,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

// https://platform.claude.com/docs/en/build-with-claude/streaming#thinking-delta
const ANTHROPIC_BLOCK_SIGNALS: Readonly<Record<AnthropicMessagesAssistantContentBlock['type'], boolean>> = {
  text: false,
  thinking: true,
  redacted_thinking: true,
  tool_use: true,
  server_tool_use: true,
  mcp_tool_use: true,
  web_search_tool_result: true,
  web_fetch_tool_result: true,
  advisor_tool_result: true,
  code_execution_tool_result: true,
  bash_code_execution_tool_result: true,
  text_editor_code_execution_tool_result: true,
  tool_search_tool_result: true,
  mcp_tool_result: true,
  container_upload: false,
  mcp_tool_listing: false,
  fallback: false,
  compaction: false,
};

const ANTHROPIC_DELTA_OUTPUT_FIELDS: Readonly<Record<AnthropicMessagesContentBlockDeltaEvent['delta']['type'], string | null>> = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  input_json_delta: 'partial_json',
  citations_delta: 'citation',
  signature_delta: null,
  compaction_delta: null,
};

export const isAnthropicMessagesFirstOutputToken = (event: AnthropicMessagesStreamEventEx): boolean => {
  if (event.type === 'content_block_start') {
    const block = event.content_block;
    if (block.type === 'text') return nonEmptyString(block.text);
    if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
      return nonEmptyString(block.name);
    }
    return Object.hasOwn(ANTHROPIC_BLOCK_SIGNALS, block.type) ? ANTHROPIC_BLOCK_SIGNALS[block.type] : false;
  }
  if (event.type !== 'content_block_delta') return false;
  const delta = event.delta;
  if (!Object.hasOwn(ANTHROPIC_DELTA_OUTPUT_FIELDS, delta.type)) return false;
  const field = ANTHROPIC_DELTA_OUTPUT_FIELDS[delta.type];
  if (field === null) return false;
  const value = (delta as unknown as Record<string, unknown>)[field];
  return field === 'citation' ? value !== undefined : nonEmptyString(value);
};
