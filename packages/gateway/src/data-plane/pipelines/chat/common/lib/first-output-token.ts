import type {
  AnthropicMessagesAssistantContentBlock,
  AnthropicMessagesContentBlockDeltaEvent,
  AnthropicMessagesContentBlockStartEvent,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPart, GeminiGenerateContentResult } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsReasoningItemEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesOutputItemEx } from '@floway-dev/protocols/openai-responses';
import type { ChatTargetApi } from '@floway-dev/upstream';

export type FirstOutputTokenSignal =
  | { readonly type: 'decode' }
  | { readonly type: 'runtime-output'; readonly outputType: string };

const decodeSignal = (hasOutput: boolean): FirstOutputTokenSignal | null =>
  hasOutput ? { type: 'decode' } : null;

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export const firstOutputTokenSignal = <T>(
  frame: ProtocolFrame<T>,
  targetApi: ChatTargetApi,
): FirstOutputTokenSignal | null => {
  if (frame.type === 'done' || !isJsonObject(frame.event)) return null;

  if (targetApi === 'anthropicMessages') return anthropicMessagesTimingSignal(frame.event);
  if (targetApi === 'geminiGenerateContent') return geminiGenerateContentTimingSignal(frame.event);
  if (targetApi === 'openaiResponses') return responsesTimingSignal(frame.event);
  return decodeSignal(isOpenAIChatCompletionsOutputEvent(frame.event));
};

// Empty text blocks can be announced before upstream generation is invoked.
// Thinking blocks observed in model-backed producers instead follow generated
// reasoning, including hidden thinking that never exposes readable text.
// https://github.com/xwteam/gemini2api/blob/6b60269a93f075b7cd71d3e0b3161956f10aadef/app/routers/claude.py#L218-L246
// https://github.com/vllm-project/vllm/blob/3709632ff2944a5f2ecdacc84ede5cd134b7ae08/vllm/entrypoints/anthropic/serving.py#L1065-L1093
// https://platform.claude.com/docs/en/build-with-claude/streaming#thinking-delta
const ANTHROPIC_BLOCK_TIMING_SIGNALS = {
  text: null,
  thinking: 'decode',
  redacted_thinking: 'decode',
  tool_use: 'decode',
  server_tool_use: 'decode',
  mcp_tool_use: 'decode',
  // https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools#the-server_tool_use-block
  web_search_tool_result: 'runtime-output',
  web_fetch_tool_result: 'runtime-output',
  advisor_tool_result: 'runtime-output',
  code_execution_tool_result: 'runtime-output',
  bash_code_execution_tool_result: 'runtime-output',
  text_editor_code_execution_tool_result: 'runtime-output',
  tool_search_tool_result: 'runtime-output',
  mcp_tool_result: 'runtime-output',
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/2979ed5cef4b2f059b95af23e08728c01e588f86/src/resources/beta/messages/messages.ts#L4869-L4887
  container_upload: null,
  mcp_tool_listing: null,
  fallback: null,
  compaction: null,
} satisfies Record<AnthropicMessagesAssistantContentBlock['type'], FirstOutputTokenSignal['type'] | null>;

const isAnthropicBlockType = (type: unknown): type is keyof typeof ANTHROPIC_BLOCK_TIMING_SIGNALS =>
  typeof type === 'string' && Object.hasOwn(ANTHROPIC_BLOCK_TIMING_SIGNALS, type);

const anthropicMessagesTimingSignal = (event: Record<string, unknown>): FirstOutputTokenSignal | null => {
  if (event.type === 'content_block_start') {
    if (!isJsonObject(event.content_block)) return null;
    const block = event.content_block as Partial<AnthropicMessagesContentBlockStartEvent['content_block']>;
    if (block.type === 'text') return decodeSignal(nonEmptyString(block.text));
    if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
      if (!nonEmptyString(block.name)) return null;
      // https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling#the-caller-field-in-responses
      if ((block.type === 'tool_use' || block.type === 'server_tool_use') && block.caller !== undefined && block.caller.type !== 'direct') {
        return { type: 'runtime-output', outputType: block.type };
      }
    }
    if (!isAnthropicBlockType(block.type)) return null;
    const disposition = ANTHROPIC_BLOCK_TIMING_SIGNALS[block.type];
    return disposition === 'runtime-output'
      ? { type: disposition, outputType: block.type }
      : decodeSignal(disposition === 'decode');
  }
  if (event.type !== 'content_block_delta' || !isJsonObject(event.delta)) return null;
  const delta = event.delta as Partial<AnthropicMessagesContentBlockDeltaEvent['delta']>;
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/2979ed5cef4b2f059b95af23e08728c01e588f86/src/resources/beta/messages/messages.ts#L6139-L6145
  // https://github.com/anthropics/anthropic-sdk-python/blob/b4b7916deaf4e5570cd627b1ae7ee4394a4de39f/src/anthropic/types/beta/beta_usage.py#L38-L72
  switch (delta.type) {
  case 'text_delta':
    return decodeSignal(nonEmptyString(delta.text));
  case 'thinking_delta':
    return decodeSignal(nonEmptyString(delta.thinking));
  case 'input_json_delta':
    return decodeSignal(nonEmptyString(delta.partial_json));
  case 'citations_delta':
    return decodeSignal(delta.citation !== undefined);
  case 'signature_delta':
  case 'compaction_delta':
  default:
    return null;
  }
};

// https://ai.google.dev/api/generate-content#Part
const hasGeminiGenerateContentPartOutput = (part: GeminiGenerateContentPart): boolean =>
  nonEmptyString(part.text)
  || (part.functionCall !== undefined && nonEmptyString(part.functionCall.name))
  || part.inlineData !== undefined
  || part.executableCode !== undefined;

const geminiGenerateContentTimingSignal = (event: Record<string, unknown>): FirstOutputTokenSignal | null => {
  const candidates = (event as GeminiGenerateContentResult).candidates;
  return decodeSignal(
    Array.isArray(candidates)
    && candidates.some(candidate => (candidate.content?.parts ?? []).some(hasGeminiGenerateContentPartOutput)),
  );
};

const hasResponsesText = (part: unknown): boolean => {
  if (!isJsonObject(part)) return false;
  return nonEmptyString(part.text) || nonEmptyString(part.refusal);
};

// https://github.com/vllm-project/vllm/blob/3709632ff2944a5f2ecdacc84ede5cd134b7ae08/vllm/entrypoints/openai/responses/streaming_events.py#L562-L595
// https://developers.openai.com/api/docs/guides/reasoning#reasoning-summaries
const RESPONSES_ITEM_TIMING_SIGNALS = {
  message: 'decode',
  reasoning: 'decode',
  function_call: 'decode',
  custom_tool_call: 'decode',
  mcp_call: 'decode',
  mcp_approval_request: 'decode',
  web_search_call: 'decode',
  file_search_call: 'decode',
  computer_call: 'decode',
  tool_search_call: 'decode',
  program: 'decode',
  agent_message: 'decode',
  multi_agent_call: 'decode',
  code_interpreter_call: 'decode',
  local_shell_call: 'decode',
  shell_call: 'decode',
  apply_patch_call: 'decode',
  image_generation_call: 'decode',
  // https://developers.openai.com/api/docs/guides/function-calling#how-it-works
  // https://developers.openai.com/api/docs/guides/tools-tool-search#add-tools-at-a-specific-point-in-the-input
  // https://developers.openai.com/api/docs/guides/tools-connectors-mcp#approvals
  // https://github.com/openai/openai-node/blob/61539248cbe04665de68a71e6fd878127ae4db87/src/resources/responses/responses.ts#L5726-L5754
  function_call_output: null,
  custom_tool_call_output: null,
  computer_call_output: null,
  local_shell_call_output: null,
  apply_patch_call_output: null,
  additional_tools: null,
  mcp_approval_response: null,
  // https://developers.openai.com/api/docs/guides/tools-tool-search#hosted-tool-search
  // https://developers.openai.com/api/docs/guides/tools-shell#shell-output-in-responses
  // https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling#understand-program-response-items
  tool_search_output: 'runtime-output',
  program_output: 'runtime-output',
  multi_agent_call_output: 'runtime-output',
  shell_call_output: 'runtime-output',
  // https://github.com/sgl-project/sglang/blob/de487f8039e06853b5f376fd5f068ea9d7c400bb/sgl-model-gateway/src/routers/grpc/regular/responses/streaming.rs#L542-L613
  mcp_list_tools: null,
  // https://developers.openai.com/api/docs/guides/compaction
  // https://github.com/openai/codex/blob/e0a64cf2bc4535eb330c22857260a7856c1e8749/codex-rs/protocol/src/models.rs#L1226-L1252
  compaction: null,
  compaction_summary: null,
  context_compaction: null,
} satisfies Record<OpenAIResponsesOutputItemEx['type'], 'decode' | 'runtime-output' | null>;

const isKnownResponsesItemType = (type: string): type is keyof typeof RESPONSES_ITEM_TIMING_SIGNALS =>
  Object.hasOwn(RESPONSES_ITEM_TIMING_SIGNALS, type);

const responsesItemTimingSignal = (item: unknown, added: boolean): FirstOutputTokenSignal | null => {
  if (!isJsonObject(item) || typeof item.type !== 'string') return null;
  const disposition = isKnownResponsesItemType(item.type)
    ? RESPONSES_ITEM_TIMING_SIGNALS[item.type]
    : added ? 'decode' : null;
  if (disposition === null) return null;
  // https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling#understand-program-response-items
  if (disposition === 'decode' && isJsonObject(item.caller) && item.caller.type === 'program') {
    return { type: 'runtime-output', outputType: item.type };
  }
  return disposition === 'runtime-output'
    ? { type: disposition, outputType: item.type }
    : { type: disposition };
};

const responsesTimingSignal = (event: Record<string, unknown>): FirstOutputTokenSignal | null => {
  switch (event.type) {
  case 'response.output_item.added':
  case 'response.output_item.done':
    return responsesItemTimingSignal(event.item, event.type === 'response.output_item.added');
  // https://github.com/openai/openai-node/blob/1bbc425c836eca65222e7a3a2e79e53a6881ce9c/src/resources/responses/responses.ts#L7769-L7886
  case 'response.shell_call_output_content.delta': {
    if (!isJsonObject(event.delta)) return null;
    return nonEmptyString(event.delta.stdout) || nonEmptyString(event.delta.stderr)
      ? { type: 'runtime-output', outputType: 'shell_call_output' }
      : null;
  }
  case 'response.shell_call_output_content.done':
    return { type: 'runtime-output', outputType: 'shell_call_output' };
  case 'response.completed':
  case 'response.incomplete':
  case 'response.failed': {
    // https://github.com/openresponses/openresponses/blob/7078a8f1aecd3d1cd41c9891e21c307fcda7f4af/schema/events.tsp#L5-L37
    if (!isJsonObject(event.response) || !Array.isArray(event.response.output)) return null;
    let runtimeSignal: FirstOutputTokenSignal | null = null;
    for (const item of event.response.output) {
      const signal = responsesItemTimingSignal(item, false);
      if (signal?.type === 'decode') return signal;
      if (runtimeSignal === null && signal !== null) runtimeSignal = signal;
    }
    return runtimeSignal;
  }
  default:
    return decodeSignal(hasOpenAIResponsesOutputData(event));
  }
};

// https://github.com/openai/openai-python/tree/ef676dbc199bc09d12a1d051f3b8b2486aa53dc2/src/openai/types/responses
const hasOpenAIResponsesOutputData = (event: Record<string, unknown>): boolean => {
  switch (event.type) {
  case 'response.content_part.added':
  case 'response.content_part.done':
  case 'response.reasoning_summary_part.added':
  case 'response.reasoning_summary_part.done':
    return hasResponsesText(event.part);
  case 'response.output_text.done':
  case 'response.reasoning.done':
  case 'response.reasoning_text.done':
  case 'response.reasoning_summary_text.done':
    return nonEmptyString(event.text);
  case 'response.refusal.done':
    return nonEmptyString(event.refusal);
  case 'response.function_call_arguments.done':
  case 'response.mcp_call_arguments.done':
    return nonEmptyString(event.arguments);
  case 'response.custom_tool_call_input.done':
    return nonEmptyString(event.input);
  case 'response.code_interpreter_call_code.done':
    return nonEmptyString(event.code);
  case 'response.shell_call_command.added':
  case 'response.shell_call_command.done':
    return nonEmptyString(event.command);
  case 'response.apply_patch_call_operation_diff.done':
    return nonEmptyString(event.diff);
  default:
    return typeof event.type === 'string'
      && event.type.startsWith('response.')
      && event.type.endsWith('.delta')
      && nonEmptyString(event.delta);
  }
};

// https://github.com/openai/openai-python/blob/ef676dbc199bc09d12a1d051f3b8b2486aa53dc2/src/openai/types/chat/chat_completion_chunk.py#L37-L79
const hasToolCallOutput = (call: {
  readonly function?: { readonly name?: string; readonly arguments?: string };
  readonly custom?: { readonly name?: string; readonly input?: string };
}): boolean =>
  nonEmptyString(call.function?.name)
  || nonEmptyString(call.function?.arguments)
  || nonEmptyString(call.custom?.name)
  || nonEmptyString(call.custom?.input);

// https://github.com/OpenRouterTeam/docs/blob/427f46bb902c41b6c475dc46e9541c2c4ab9cc90/guides/best-practices/reasoning-tokens.mdx
const hasReasoningDetailsOutput = (details: unknown): boolean =>
  Array.isArray(details)
  && details.some(detail =>
    isJsonObject(detail)
    && ((detail.type === 'reasoning.text' && nonEmptyString(detail.text))
      || (detail.type === 'reasoning.summary' && nonEmptyString(detail.summary))));

const hasReasoningItemsOutput = (items: unknown): boolean =>
  Array.isArray(items)
  && items.some(item => {
    if (!isJsonObject(item) || item.type !== 'reasoning') return false;
    const summary = (item as Partial<OpenAIChatCompletionsReasoningItemEx>).summary;
    return Array.isArray(summary) && summary.some(part => isJsonObject(part) && nonEmptyString(part.text));
  });

const isOpenAIChatCompletionsOutputEvent = (event: Record<string, unknown>): boolean => {
  const choices = event.choices as OpenAIChatCompletionsStreamEvent['choices'] | undefined;
  return Array.isArray(choices) && choices.some(choice => {
    if (!isJsonObject(choice) || !isJsonObject(choice.delta)) return false;
    const delta: Record<string, unknown> = choice.delta;
    const audio = isJsonObject(delta.audio) ? delta.audio : undefined;
    const fnCall = isJsonObject(delta.function_call) ? delta.function_call : undefined;
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : undefined;
    return nonEmptyString(delta.content)
      || nonEmptyString(delta.refusal)
      || nonEmptyString(delta.reasoning)
      || nonEmptyString(delta.reasoning_content)
      || nonEmptyString(delta.reasoning_text)
      || nonEmptyString(audio?.data)
      || nonEmptyString(audio?.transcript)
      || (fnCall !== undefined && hasToolCallOutput({
        function: {
          ...(typeof fnCall.name === 'string' ? { name: fnCall.name } : {}),
          ...(typeof fnCall.arguments === 'string' ? { arguments: fnCall.arguments } : {}),
        },
      }))
      || toolCalls?.some(call => isJsonObject(call) && hasToolCallOutput({
        ...(isJsonObject(call.function) ? {
          function: {
            ...(typeof call.function.name === 'string' ? { name: call.function.name } : {}),
            ...(typeof call.function.arguments === 'string' ? { arguments: call.function.arguments } : {}),
          },
        } : {}),
        ...(isJsonObject(call.custom) ? {
          custom: {
            ...(typeof call.custom.name === 'string' ? { name: call.custom.name } : {}),
            ...(typeof call.custom.input === 'string' ? { input: call.custom.input } : {}),
          },
        } : {}),
      })) === true
      || hasReasoningDetailsOutput(delta.reasoning_details)
      || hasReasoningItemsOutput(delta.reasoning_items);
  });
};
