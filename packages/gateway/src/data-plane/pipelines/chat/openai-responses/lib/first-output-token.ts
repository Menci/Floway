import type {
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const hasResponsesText = (part: unknown): boolean => {
  const content = part as { text?: unknown; refusal?: unknown } | null | undefined;
  return nonEmptyString(content?.text) || nonEmptyString(content?.refusal);
};

// Model-output item announcements approximate decode start even when a producer
// opens an empty body; client-supplied input results, MCP listings, and
// compaction boundaries are excluded from ordinary decode timing.
// https://github.com/vllm-project/vllm/blob/3709632ff2944a5f2ecdacc84ede5cd134b7ae08/vllm/entrypoints/openai/responses/streaming_events.py#L562-L595
// https://developers.openai.com/api/docs/guides/reasoning#reasoning-summaries
const RESPONSES_ITEM_STARTS_OUTPUT = {
  message: true,
  reasoning: true,
  function_call: true,
  custom_tool_call: true,
  mcp_call: true,
  mcp_approval_request: true,
  web_search_call: true,
  file_search_call: true,
  computer_call: true,
  tool_search_call: true,
  program: true,
  agent_message: true,
  multi_agent_call: true,
  code_interpreter_call: true,
  local_shell_call: true,
  shell_call: true,
  apply_patch_call: true,
  image_generation_call: true,
  tool_search_output: true,
  program_output: true,
  multi_agent_call_output: true,
  shell_call_output: true,
  function_call_output: false,
  custom_tool_call_output: false,
  computer_call_output: false,
  local_shell_call_output: false,
  apply_patch_call_output: false,
  additional_tools: false,
  mcp_approval_response: false,
  mcp_list_tools: false,
  compaction: false,
  compaction_summary: false,
  context_compaction: false,
} satisfies Record<OpenAIResponsesOutputItemEx['type'], boolean>;

const isOutputItemFirstToken = (item: OpenAIResponsesOutputItemEx | null | undefined, added: boolean): boolean => {
  if (item == null) return false;
  return Object.hasOwn(RESPONSES_ITEM_STARTS_OUTPUT, item.type)
    ? RESPONSES_ITEM_STARTS_OUTPUT[item.type]
    : added;
};

export const isOpenAIResponsesFirstOutputToken = (event: OpenAIResponsesStreamEventEx): boolean => {
  switch (event.type) {
  case 'response.output_item.added':
    return isOutputItemFirstToken(event.item, true);
  case 'response.output_item.done':
    return isOutputItemFirstToken(event.item, false);
  case 'response.shell_call_output_content.delta':
    return nonEmptyString(event.delta.stdout) || nonEmptyString(event.delta.stderr);
  case 'response.shell_call_output_content.done':
    return true;
  case 'response.completed':
  case 'response.incomplete':
  case 'response.failed':
    return event.response.output.some(item => isOutputItemFirstToken(item, false));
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
  default: {
    const raw = event as { readonly type?: unknown; readonly delta?: unknown };
    return typeof raw.type === 'string'
      && raw.type.startsWith('response.')
      && raw.type.endsWith('.delta')
      && nonEmptyString(raw.delta);
  }
  }
};
