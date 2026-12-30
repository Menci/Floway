import type { SourceReading } from '../../../composition/reading.ts';
import type {
  IRInputAssistantContentPart,
  IRInputAssistantItem,
  IRInputRequestHeader,
  IRInputSettings,
  IRInputTool,
  IRInputToolChoice,
  IRInputToolSelector,
  IRInputOutputFormat,
  IRInputMedia,
  IRInputTextPart,
  IRInputToolResultContentPart,
  IRInputToolResultItem,
  IRInputTurn,
  IRInputUserContentPart,
  IRInputClientItem,
} from '../../../ir/input/types.ts';
import { lowerOpenAIResponsesAgentMessageContent } from '../../../lowering/openai-responses/agent-message.ts';
import { lowerOpenAIResponsesStandaloneToolOutputContent } from '../../../lowering/openai-responses/standalone-tool-output.ts';
import { TranslateInputException } from '../../../shared/input-error.ts';
import { isAllowedToolsMode } from '../../../shared/tool-choice.ts';
import { requireCallableSelector } from './allowed-tools.ts';
import { partitionOpenAIResponsesTurns, type OpenAIResponsesConversationTurn } from './conversation-turns.ts';
import { rejectProgramCaller, rejectProgrammaticOpenAIResponsesPayload } from './programmatic-tooling.ts';
import type { OpenAIResponsesSourceAssistantTurn } from './round-trip.ts';
import {
  isJsonObject,
  isLazyText,
  isTextValue,
  isTextValueNonEmpty,
  type TextValue,
} from '@floway-dev/json-shared';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesInputContent,
  OpenAIResponsesInputMessage,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';

const imageMedia = (part: Extract<OpenAIResponsesInputContent<TextValue>, { type: 'input_image' }>): IRInputMedia => {
  if (isTextValue(part.image_url)) return { source_kind: 'url', url: part.image_url };
  if (typeof part.file_id === 'string') return { source_kind: 'file', file_id: part.file_id };
  throw new TranslateInputException('An OpenAI Responses input_image requires image_url or file_id.');
};

const fileMedia = (part: Extract<OpenAIResponsesInputContent<TextValue>, { type: 'input_file' }>): IRInputMedia => {
  if (typeof part.file_id === 'string') return { source_kind: 'file', file_id: part.file_id };
  if (isTextValue(part.file_url)) return { source_kind: 'url', url: part.file_url };
  if (isTextValue(part.file_data)) {
    return { source_kind: 'data', data: part.file_data };
  }
  throw new TranslateInputException('An OpenAI Responses input_file requires file_id, file_url, or file_data.');
};

const audioMedia = (part: Extract<OpenAIResponsesInputContent<TextValue>, { type: 'input_audio' }>): IRInputMedia => {
  if (isTextValue(part.audio_url) && part.file_id === undefined) return { source_kind: 'url', url: part.audio_url };
  if (typeof part.file_id === 'string' && part.audio_url === undefined) return { source_kind: 'file', file_id: part.file_id };
  throw new TranslateInputException('An OpenAI Responses input_audio requires audio_url or file_id.');
};

const userContentPart = (part: OpenAIResponsesInputContent<TextValue>): IRInputUserContentPart => {
  switch (part.type) {
  case 'input_text':
  case 'output_text':
    return { type: 'text', text: part.text };
  case 'input_image': {
    const image = imageMedia(part);
    return { type: 'image', image, ...(part.detail == null ? {} : { detail: part.detail }) };
  }
  case 'input_file':
    return { type: 'file', file: fileMedia(part), ...(typeof part.filename === 'string' ? { filename: part.filename } : {}) };
  case 'input_audio':
    return { type: 'audio', audio: audioMedia(part) };
  }
};

const userContent = (content: TextValue | OpenAIResponsesInputContent<TextValue>[]): IRInputUserContentPart[] => isTextValue(content)
  ? !isTextValueNonEmpty(content) ? [] : [{ type: 'text', text: content }]
  : content.map(userContentPart);

const textPartsToIR = (message: OpenAIResponsesInputMessage<TextValue>): IRInputTextPart[] => isTextValue(message.content)
  ? !isTextValueNonEmpty(message.content) ? [] : [{ type: 'text', text: message.content }]
  : message.content.map(part => {
      if (part.type !== 'input_text' && part.type !== 'output_text') {
        throw new TranslateInputException(`Invalid '${part.type}' content part in ${message.role} message. Only 'input_text' content parts are supported in ${message.role} messages on this model.`);
      }
      return { type: 'text', text: part.text };
    });

// String content becomes one text part, including an empty string. Arrays preserve their listed parts;
// an empty list still retains the enclosing assistant message and turn.
const assistantContent = (message: Extract<OpenAIResponsesInputMessage<TextValue>, { role: 'assistant' }>): IRInputAssistantContentPart[] => isTextValue(message.content)
  ? [{ type: 'text', text: message.content }]
  : message.content.map(part => {
      if (part.type === 'input_text' || part.type === 'output_text') return { type: 'text' as const, text: part.text };
      // An assistant turn replays model output, so a refusal it produced is
      // history like any other part.
      if (part.type === 'refusal') return { type: 'refusal' as const, refusal: part.refusal };
      throw new TranslateInputException(`Cannot translate ${part.type} assistant content.`);
    });

const toolResultContent = (output: TextValue | readonly OpenAIResponsesInputContent<TextValue>[]): TextValue | readonly IRInputToolResultContentPart[] => isTextValue(output)
  ? output
  : output.map(part => {
      if (part.type === 'input_audio') return { type: 'audio' as const, audio: audioMedia(part) };
      if (part.type === 'input_image') return { type: 'image' as const, image: imageMedia(part), ...(part.detail == null ? {} : { detail: part.detail }) };
      if (part.type === 'input_file') return { type: 'file' as const, file: fileMedia(part), ...(typeof part.filename === 'string' ? { filename: part.filename } : {}) };
      return { type: 'text' as const, text: part.text };
    });

const redactLazyTextForDisplay = (value: unknown): unknown => {
  if (isLazyText(value)) return '<lazy-text>';
  if (Array.isArray(value)) return value.map(redactLazyTextForDisplay);
  if (!isJsonObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = redactLazyTextForDisplay(entry);
  }
  return out;
};

const unsupportedItem = (item: CanonicalOpenAIResponsesInputItem<TextValue>): never => {
  const rendered = JSON.stringify(redactLazyTextForDisplay(item));
  throw new TranslateInputException(`Invalid input item: ${rendered}`);
};

const assistantItems = (items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[]): IRInputAssistantItem[] => items.map((item): IRInputAssistantItem | undefined => {
  rejectProgramCaller(item);
  switch (item.type) {
  case 'message': {
    if (item.role !== 'assistant') throw new TranslateInputException(`Invalid assistant message role '${item.role}'.`);
    const content = assistantContent(item);
    // An explicitly empty assistant message still occupies a turn: dropping it
    // would put the client runs on either side next to each other, and every
    // target that combines adjacent same-role messages would merge them.
    return { type: 'message' as const, content };
  }
  case 'reasoning':
  {
    const summary = item.summary.flatMap(part => !isTextValueNonEmpty(part.text) ? [] : [part.text]);
    const content = (item.content ?? []).flatMap(part => !isTextValueNonEmpty(part.text) ? [] : [part.text]);
    // No readable text means nothing any target could replay.
    if (summary.length === 0 && content.length === 0) return undefined;
    return { type: 'reasoning' as const, ...(summary.length === 0 ? {} : { summary }), ...(content.length === 0 ? {} : { content }) };
  }
  case 'function_call':
    return { type: 'function_call' as const, call_id: item.call_id, name: item.name, ...('namespace' in item && typeof item.namespace === 'string' ? { namespace: item.namespace } : {}), arguments: item.arguments };
  case 'custom_tool_call':
    return { type: 'custom_tool_call' as const, call_id: item.call_id, name: item.name, ...('namespace' in item && typeof item.namespace === 'string' ? { namespace: item.namespace } : {}), input: item.input };
  case 'item_reference':
  case 'web_search_call':
  case 'image_generation_call':
    return unsupportedItem(item);
  default:
    unsupportedItem(item);
  }
}).filter((item): item is IRInputAssistantItem => item !== undefined);

const clientItems = (items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[], startIndex: number): IRInputClientItem[] => items.flatMap((item, offset): IRInputClientItem[] => {
  rejectProgramCaller(item);
  switch (item.type) {
  case 'message':
    switch (item.role) {
    case 'user': return [{ type: 'message' as const, role: 'user' as const, content: userContent(item.content) }];
    case 'system':
    case 'developer': return [{ type: 'message' as const, role: item.role, content: textPartsToIR(item) }];
    default: throw new TranslateInputException(`Invalid role '${item.role}' in input message.`);
    }
  case 'agent_message': {
    const lowered = lowerOpenAIResponsesAgentMessageContent(item);
    if (!lowered.ok) throw new TranslateInputException(lowered.message, { param: lowered.param });
    return [{ type: 'message' as const, role: 'user' as const, content: userContent(lowered.content) }];
  }
  case 'function_call_output': {
    if (item.call_id == null) {
      const lowered = lowerOpenAIResponsesStandaloneToolOutputContent(item, startIndex + offset);
      if (!lowered.ok) throw new TranslateInputException(lowered.message, { param: lowered.param });
      return [{ type: 'message' as const, role: 'user' as const, content: userContent(lowered.content) }];
    }
    const result: IRInputToolResultItem = {
      type: 'tool_result',
      call_id: item.call_id,
      output: toolResultContent(item.output),
      tool_kind: 'function',
      ...(item.status === 'incomplete' ? { is_error: true } : {}),
    };
    return [result];
  }
  case 'custom_tool_call_output':
    return [{
      type: 'tool_result' as const,
      call_id: item.call_id,
      output: toolResultContent(item.output),
      tool_kind: 'custom' as const,
      ...(item.status === 'incomplete' ? { is_error: true } : {}),
    }];
  // Deferred inventories contribute declarations to the request header; they are not conversational model output.
  case 'additional_tools':
  case 'tool_search_output':
    return [];
  default:
    return unsupportedItem(item);
  }
});

const openaiResponsesInstructionsToIR = (instructions: TextValue | null | undefined): IRInputTurn | undefined =>
  instructions != null && isTextValueNonEmpty(instructions)
    ? { kind: 'client', items: [{ type: 'instruction', content: [{ type: 'text', text: instructions }] }] }
    : undefined;

const openaiResponsesTurnToIR = (turn: OpenAIResponsesConversationTurn, startIndex: number): IRInputTurn[] => {
  const items = turn.items;
  if (turn.role !== 'assistant') return [{ kind: 'client', items: clientItems(items, startIndex) }];
  // Keep an assistant turn even when all its items are dropped, preserving its boundary between client turns.
  return [{ kind: 'assistant', items: assistantItems(items) }];
};

const toolToIR = (tool: Extract<OpenAIResponsesTool, { type: 'function' | 'custom' }>, namespace?: string): IRInputTool => {
  // Preserve namespace/name identity here; flat-name targets allocate wire names later.
  const group = namespace ?? ('namespace' in tool && typeof tool.namespace === 'string' ? tool.namespace : undefined);
  const identity = group === undefined ? {} : { namespace: group };
  if (tool.type === 'custom') {
    const format = tool.format;
    return {
      type: 'custom',
      name: tool.name,
      ...identity,
      ...(tool.description == null ? {} : { description: tool.description }),
      ...(format === undefined ? {} : {
        format: format.type === 'text'
          ? { type: 'text' }
          : format.type === 'grammar' && typeof format.definition === 'string' && typeof format.syntax === 'string'
            ? { type: 'grammar', definition: format.definition, syntax: format.syntax }
            : { type: 'unrecognized', value: format },
      }),
    };
  }
  return {
    type: 'function',
    name: tool.name,
    ...identity,
    ...(tool.description == null ? {} : { description: tool.description }),
    ...(tool.parameters == null ? {} : { parameters: tool.parameters }),
    ...(tool.strict == null ? {} : { strict: tool.strict }),
  };
};

const selectionToIR = (selection: { readonly type: 'function' | 'custom'; readonly name: string }, declarations: readonly IRInputTool[]): IRInputToolSelector => {
  if (declarations.some(tool => tool.type === selection.type && tool.namespace === undefined && tool.name === selection.name)) return selection;
  const qualified = declarations.filter(tool => tool.type === selection.type && tool.namespace !== undefined
    && (selection.name === `${tool.namespace}.${tool.name}` || selection.name === `${tool.namespace}__${tool.name}`));
  const first = qualified[0];
  if (first === undefined) return selection;
  if (qualified.some(tool => tool.namespace !== first.namespace || tool.name !== first.name)) {
    throw new TranslateInputException(`Cannot translate ambiguous tool selector '${selection.name}'.`);
  }
  return { type: selection.type, name: first.name, ...(first.namespace === undefined ? {} : { namespace: first.namespace }) };
};

// A selector may name a whole group, which selects each callable it holds.
const selectorOf = (payload: CanonicalOpenAIResponsesPayload<TextValue>, selector: Record<string, unknown>, declarations: readonly IRInputTool[]): IRInputToolSelector[] => {
  if (typeof selector !== 'object' || selector?.type !== 'namespace') return [selectionToIR(requireCallableSelector(selector), declarations)];
  if (typeof selector.name !== 'string' || Object.keys(selector).some(key => key !== 'type' && key !== 'name')) {
    throw new TranslateInputException('Cannot translate namespace selector extensions.');
  }
  if (!toolInventories(payload).some(tool => tool.type === 'namespace' && tool.name === selector.name)) {
    throw new TranslateInputException(`Cannot translate group selector '${String(selector.name)}' without a matching declaration.`);
  }
  return declarations.flatMap(({ type, namespace, name }) => namespace !== undefined && namespace === selector.name ? [{ type, namespace, name }] : []);
};

const toolChoiceToIR = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  choice: NonNullable<CanonicalOpenAIResponsesPayload<TextValue>['tool_choice']>,
  declarations: readonly IRInputTool[],
): IRInputToolChoice => {
  if (typeof choice === 'string') {
    if (choice === 'auto' || choice === 'none' || choice === 'required') return choice;
    // Any other bare string is a hosted selector, which names a callable this
    // IR does not carry.
    throw new TranslateInputException(`Cannot translate OpenAI Responses tool choice '${choice}'.`);
  }
  if (choice.type === 'allowed_tools') {
    const mode = choice.mode;
    if (!isAllowedToolsMode(mode) || !Array.isArray(choice.tools)) {
      throw new TranslateInputException('Cannot translate malformed allowed_tools mode or tools array.');
    }
    const tools = choice.tools.flatMap(selector => selectorOf(payload, selector, declarations));
    for (const selector of tools) {
      if (!declarations.some(tool => tool.type === selector.type && tool.namespace === selector.namespace && tool.name === selector.name)) {
        throw new TranslateInputException(`Cannot translate allowed_tools selector '${selector.name}' without a matching callable declaration.`);
      }
    }
    if (tools.length === 0 && mode === 'required') {
      throw new TranslateInputException('Cannot translate required allowed_tools with an empty callable subset.');
    }
    return { type: 'allowed_tools', mode, tools };
  }
  if (choice.type === 'function' || choice.type === 'custom') return selectionToIR(choice, declarations);
  // A hosted selector names a tool this IR does not carry.
  throw new TranslateInputException(`Cannot translate OpenAI Responses tool choice type '${choice.type}'.`);
};

// A group is a declaration container, not a callable: this IR carries the
// callables it holds, each stating the group it belongs to, so a target that
// has no groups can still spell it out.
const toolGroupToIR = (tool: OpenAIResponsesTool<TextValue>): IRInputTool[] => {
  if (tool.type === 'namespace') {
    return tool.tools.flatMap(child => {
      if (child.type !== 'function' && child.type !== 'custom') {
        throw new TranslateInputException(`Cannot translate non-callable child in namespace '${tool.name}'.`);
      }
      // A group's own description qualifies each child's, the way one merged
      // declaration states it.
      const parentDescription = tool.description === '' ? undefined : tool.description;
      const childDescription = child.description === '' ? undefined : child.description;
      return [toolToIR(
        parentDescription === undefined
          ? child
          : { ...child, description: childDescription === undefined ? parentDescription : `${parentDescription}\n\n${childDescription}` },
        tool.name,
      )];
    });
  }
  if (tool.type === 'function' || tool.type === 'custom') return [toolToIR(tool)];
  throw new TranslateInputException(`Cannot translate OpenAI Responses tool type '${tool.type}'.`);
};

// A request can defer declarations to an inventory item inside the
// conversation; those are tools like any other, not things the model said.
const toolInventories = (payload: CanonicalOpenAIResponsesPayload<TextValue>): OpenAIResponsesTool<TextValue>[] => [
  ...(payload.tools ?? []),
  ...payload.input.flatMap(item => item.type === 'additional_tools' || item.type === 'tool_search_output' ? item.tools : []),
];

// Codex declares a namespace in `tools`, again in `additional_tools`, and once
// more after each compaction, so one callable can arrive many times. The latest
// declaration is the caller's current statement of it; it takes the slot of the
// first, which keeps the declared prefix stable for prompt caching.
const latestDeclarations = (tools: readonly IRInputTool[]): IRInputTool[] =>
  [...new Map(tools.map(tool => [JSON.stringify([tool.type, tool.namespace, tool.name]), tool])).values()];

const openaiResponsesToolsToIR = (payload: CanonicalOpenAIResponsesPayload<TextValue>): Pick<IRInputRequestHeader, 'tools' | 'tool_choice'> => {
  const declarations = latestDeclarations(toolInventories(payload).flatMap(toolGroupToIR));
  const tools = declarations.length === 0 ? undefined : declarations;
  const toolChoice = payload.tool_choice == null ? undefined : toolChoiceToIR(payload, payload.tool_choice, declarations);
  return {
    ...(tools === undefined ? {} : { tools }),
    ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
  };
};

const openaiResponsesSettingsToIR = (payload: CanonicalOpenAIResponsesPayload<TextValue>): IRInputSettings => {
  const format = payload.text?.format;
  const outputFormat: IRInputOutputFormat | undefined = format === undefined || format === null ? undefined
    : format.type === 'json_schema'
      ? {
        // A caller may hand the Chat-Completions-nested spelling to the
        // Responses field; its details are still the same schema.
          ...('json_schema' in format && typeof format.json_schema === 'object' && format.json_schema !== null
            ? format.json_schema as Record<string, unknown>
            : {}),
          type: 'json_schema',
          ...('name' in format && typeof format.name === 'string' ? { name: format.name } : {}),
          ...('description' in format && typeof format.description === 'string' ? { description: format.description } : {}),
          ...('schema' in format && format.schema !== undefined && format.schema !== null && typeof format.schema === 'object'
            ? { schema: format.schema as Record<string, unknown> }
            : {}),
          ...('strict' in format && format.strict !== undefined ? { strict: format.strict } : {}),
        }
      : { type: format.type };

  return {
    stream: payload.stream === true,
    ...(payload.temperature === undefined ? {} : { temperature: payload.temperature }),
    ...(payload.top_p === undefined ? {} : { top_p: payload.top_p }),
    ...(payload.presence_penalty === undefined ? {} : { presence_penalty: payload.presence_penalty }),
    ...(payload.frequency_penalty === undefined ? {} : { frequency_penalty: payload.frequency_penalty }),
    ...(payload.max_output_tokens === undefined ? {} : { max_output_tokens: payload.max_output_tokens }),
    ...(outputFormat === undefined ? {} : { output_format: outputFormat }),
    ...(payload.metadata === undefined ? {} : { metadata: payload.metadata }),
    ...(payload.store === undefined ? {} : { store: payload.store }),
    ...(payload.service_tier === undefined ? {} : { service_tier: payload.service_tier }),
    ...(payload.parallel_tool_calls === undefined ? {} : { parallel_tool_calls: payload.parallel_tool_calls }),
    ...(payload.reasoning?.effort == null ? {} : { reasoning_effort: payload.reasoning.effort }),
    ...(payload.reasoning?.summary == null ? {} : { reasoning_summary: payload.reasoning.summary }),
    ...(payload.prompt_cache_key === undefined ? {} : { prompt_cache_key: payload.prompt_cache_key }),
    ...(payload.prompt_cache_retention === undefined ? {} : { prompt_cache_retention: payload.prompt_cache_retention }),
    ...(payload.prompt_cache_options === undefined ? {} : {
      prompt_cache_options: {
        ...(payload.prompt_cache_options.mode === undefined ? {} : { mode: payload.prompt_cache_options.mode }),
        ...(payload.prompt_cache_options.ttl === undefined ? {} : { ttl: payload.prompt_cache_options.ttl }),
      },
    }),
    ...(payload.safety_identifier === undefined ? {} : { safety_identifier: payload.safety_identifier }),
    ...(payload.user === undefined ? {} : { user: payload.user }),
    ...(payload.include === undefined ? {} : { logprobs: payload.include === null ? null : payload.include.includes('message.output_text.logprobs') }),
    ...(payload.top_logprobs === undefined ? {} : { top_logprobs: payload.top_logprobs }),
    ...(payload.text?.verbosity == null ? {} : { verbosity: payload.text.verbosity }),
  };
};

const openaiResponsesCallIds = (turn: OpenAIResponsesSourceAssistantTurn<TextValue>): readonly (string | undefined)[] => {
  const callIds: string[] = [];
  for (const item of turn) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') callIds.push(item.call_id);
  }
  return callIds;
};

export const readOpenAIResponsesRequest = (canonical: CanonicalOpenAIResponsesPayload<TextValue>): SourceReading<OpenAIResponsesSourceAssistantTurn<TextValue>> => {
  rejectProgrammaticOpenAIResponsesPayload(canonical);

  const instruction = openaiResponsesInstructionsToIR(canonical.instructions);
  let itemIndex = 0;
  return {
    request: {
      settings: openaiResponsesSettingsToIR(canonical),
      ...openaiResponsesToolsToIR(canonical),
    },
    turns: [
      ...(instruction === undefined ? [] : [{ kind: 'client' as const, toIRInputTurns: () => [instruction] }]),
      ...partitionOpenAIResponsesTurns(canonical.input).map(turn => {
        const startIndex = itemIndex;
        itemIndex += turn.items.length;
        return turn.role === 'assistant'
          ? {
              kind: 'assistant' as const,
              assistantTurn: turn.items,
              toIRInputTurns: () => openaiResponsesTurnToIR(turn, startIndex),
              callIds: () => openaiResponsesCallIds(turn.items),
            }
          : { kind: 'client' as const, toIRInputTurns: () => openaiResponsesTurnToIR(turn, startIndex) };
      }),
    ],
  };
};
