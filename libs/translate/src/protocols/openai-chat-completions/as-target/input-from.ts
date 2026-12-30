import type { IRInputAssistantItemWithCallIds, IRInputClientItemWithCallIds, IRInputToolResultItemWithCallId, IRInputTurnWithCallIds } from '../../../composition/request/call-ids.ts';
import { requireStreaming } from '../../../ir/input/streaming.ts';
import type { IRInputRequestHeader, IRInputSettings, IRInputTool, IRInputToolChoice, IRInputDocument, IRInputMedia, IRInputToolResultContentPart, IRInputClientItem } from '../../../ir/input/types.ts';
import { requireKnownCustomToolFormat } from '../../../shared/custom-tool.ts';
import { isDataURL, parseDataURL, toBase64DataURL } from '../../../shared/data-url.ts';
import { DOCUMENT_CLOSE_TAG, documentImage, documentOpening } from '../../../shared/document.ts';
import { TranslateInputException } from '../../../shared/input-error.ts';
import { reasoningEffortForBudget, type BudgetToEffortThresholds } from '../../../shared/reasoning-budget.ts';
import type { TranslateOptions } from '../../../types.ts';
import {
  concatTextValues,
  isTextValue,
  isTextValueNonEmpty,
  type TextValue,
} from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsStreamOptionsEx,
  OpenAIChatCompletionsToolCall,
  OpenAIChatCompletionsTool,
  OpenAIChatCompletionsUserContentPart,
} from '@floway-dev/protocols/openai-chat-completions';

// Chat Completions names a container while the input IR keeps MIME types.
const audioFormat = (mediaType: string): string => {
  const base = mediaType.split(';', 1)[0]!.trim().toLowerCase();
  if (base === 'audio/wav') return 'wav';
  if (base === 'audio/mpeg' || base === 'audio/mp3') return 'mp3';
  throw new TranslateInputException(`Cannot translate audio MIME type '${mediaType}' to OpenAI Chat Completions.`);
};

const audioFromDataUrl = (url: TextValue): OpenAIChatCompletionsUserContentPart<TextValue> => {
  const parsed = parseDataURL(url);
  if (parsed.media_type === undefined) throw new TranslateInputException('Cannot translate an untyped audio data URL to OpenAI Chat Completions.');
  return { type: 'input_audio', input_audio: { data: parsed.data, format: audioFormat(parsed.media_type) } };
};

const audioPart = (media: IRInputMedia): OpenAIChatCompletionsUserContentPart<TextValue> => {
  switch (media.source_kind) {
  case 'base64':
    if (media.media_type === undefined) throw new TranslateInputException('Cannot translate untyped audio to OpenAI Chat Completions.');
    return { type: 'input_audio', input_audio: { data: media.data, format: audioFormat(media.media_type) } };
  case 'url':
    if (!isDataURL(media.url)) throw new TranslateInputException('Cannot translate a remote audio URL to OpenAI Chat Completions.');
    return audioFromDataUrl(media.url);
  case 'data':
    if (!isDataURL(media.data)) throw new TranslateInputException('Cannot translate untyped audio data to OpenAI Chat Completions.');
    return audioFromDataUrl(media.data);
  case 'file':
    throw new TranslateInputException('Cannot translate file_id-only audio content to OpenAI Chat Completions.');
  }
};

const dataUrl = (media: Extract<IRInputMedia, { source_kind: 'base64' }>, requireMediaType: boolean): TextValue => media.media_type === undefined && !requireMediaType
  ? media.data
  : toBase64DataURL(media.media_type ?? 'application/octet-stream', media.data);

const imageUrlPart = (media: IRInputMedia, detail?: string | null): OpenAIChatCompletionsUserContentPart<TextValue> => ({
  type: 'image_url',
  image_url: {
    url: media.source_kind === 'url' ? media.url
      : media.source_kind === 'data' ? isDataURL(media.data) ? media.data : toBase64DataURL('application/octet-stream', media.data)
        : media.source_kind === 'base64' ? dataUrl(media, true)
          : (() => { throw new TranslateInputException('Cannot translate file_id-only image content to OpenAI Chat Completions.'); })(),
    ...(detail == null ? {} : { detail }),
  },
});

const filePart = (media: IRInputMedia, filename?: string | null): OpenAIChatCompletionsUserContentPart<TextValue> => {
  const name = filename == null ? {} : { filename };
  switch (media.source_kind) {
  case 'file': return { type: 'file', file: { file_id: media.file_id, ...name } };
  case 'data': return { type: 'file', file: { file_data: media.data, ...name } };
  case 'base64': return { type: 'file', file: { file_data: dataUrl(media, false), ...name } };
  case 'url': throw new TranslateInputException('Cannot translate a file URL to OpenAI Chat Completions.');
  }
};

const documentParts = (document: IRInputDocument): OpenAIChatCompletionsUserContentPart<TextValue>[] => {
  const source = document.source;
  const content = source.source_kind === 'media'
    ? [filePart(source.media)]
    : source.source_kind === 'text'
      ? [{ type: 'text' as const, text: source.text }]
      : source.content.map(part => part.type === 'text'
          ? { type: 'text' as const, text: part.text }
          : imageUrlPart(documentImage(part), part.detail));
  return [{ type: 'text', text: documentOpening(document) }, ...content, { type: 'text', text: DOCUMENT_CLOSE_TAG }];
};

const userContent = (item: Extract<IRInputClientItem, { type: 'message'; role: 'user' }>): TextValue | OpenAIChatCompletionsUserContentPart<TextValue>[] => {
  if (item.content.every(part => part.type === 'text')) return concatTextValues(...item.content.map(part => part.text));
  return item.content.flatMap(part => {
    switch (part.type) {
    case 'text': return { type: 'text' as const, text: part.text };
    case 'image': return imageUrlPart(part.image, part.detail);
    case 'file': return filePart(part.file, part.filename);
    case 'document': return documentParts(part.document);
    case 'audio': return audioPart(part.audio);
    }
  });
};

/**
 * A Chat `tool` message admits only text, while the input IR tool result may carry
 * attachments. Image, file, audio, and document parts are lifted into a user message
 * that follows the result, so the target still receives them.
 *
 * https://github.com/openai/openai-node/blob/61539248cbe04665de68a71e6fd878127ae4db87/src/resources/chat/completions/completions.ts#L1893-L1908
 * https://github.com/vercel/ai/blob/c093ee7458ccd5dada05d8461041e47c24ee55c0/packages/google/src/convert-to-google-messages.ts#L137-L180
 */
const openaiChatCompletionsToolResultContent = (
  callId: string,
  output: TextValue | readonly IRInputToolResultContentPart[],
  inlineMedia: boolean,
): {
  readonly content: TextValue | OpenAIChatCompletionsUserContentPart<TextValue>[];
  readonly lifted: OpenAIChatCompletionsUserContentPart<TextValue>[];
} => {
  if (isTextValue(output)) return { content: output, lifted: [] };
  if (inlineMedia) {
    if (output.every(part => part.type === 'text')) {
      return { content: concatTextValues(...output.map(part => part.text)), lifted: [] };
    }
    const parts = output.flatMap((part): OpenAIChatCompletionsUserContentPart<TextValue>[] => {
      switch (part.type) {
      case 'text': return [{ type: 'text', text: part.text }];
      case 'image': return [imageUrlPart(part.image, part.detail)];
      case 'file': return [filePart(part.file, part.filename)];
      case 'audio': return [audioPart(part.audio)];
      case 'document': return documentParts(part.document);
      }
    });
    return { content: parts, lifted: [] };
  }
  const text = concatTextValues(...output.flatMap(part => part.type === 'text' ? [part.text] : []));
  const lifted = output.flatMap(part => part.type === 'image'
    ? [imageUrlPart(part.image, part.detail)]
    : part.type === 'file' ? [filePart(part.file, part.filename)]
      : part.type === 'audio' ? [audioPart(part.audio)]
        : part.type === 'document' ? documentParts(part.document) : []);
  if (lifted.length === 0) return { content: text, lifted: [] };
  const kinds = new Set(output.flatMap(part => part.type === 'image' || part.type === 'file' || part.type === 'audio' || part.type === 'document' ? [part.type] : []));
  const noun = kinds.size > 1 ? 'Attachments' : kinds.has('image') ? 'Image output' : kinds.has('file') ? 'File output' : kinds.has('audio') ? 'Audio output' : 'Document output';
  return {
    content: !isTextValueNonEmpty(text) ? `${noun} is attached in the following user message.` : text,
    lifted: [{ type: 'text', text: `${noun} from tool call ${callId}:` }, ...lifted],
  };
};

const assistantMessage = (items: readonly IRInputAssistantItemWithCallIds[]): OpenAIChatCompletionsMessageEx<TextValue>[] => {
  const text: TextValue[] = [];
  const refusals: TextValue[] = [];
  const reasoning: TextValue[] = [];
  const toolCalls: OpenAIChatCompletionsToolCall<TextValue>[] = [];
  let hasMessage = false;
  for (const item of items) {
    switch (item.type) {
    case 'message':
      hasMessage = true;
      for (const part of item.content) if (part.type === 'text') text.push(part.text); else refusals.push(part.refusal);
      break;
    case 'reasoning':
      // We write readable reasoning as reasoning_text; input IR does not retain the source alias spelling.
      if (item.summary !== undefined) reasoning.push(...item.summary);
      if (item.content !== undefined) reasoning.push(...item.content);
      break;
    case 'function_call':
      toolCalls.push({
        id: item.call_id,
        type: 'function',
        // Chat requires argument text; omitted source arguments use an empty JSON object.
        function: { name: item.name, arguments: item.arguments ?? '{}' },
      });
      break;
    case 'custom_tool_call':
      toolCalls.push({ id: item.call_id, type: 'custom', custom: { name: item.name, input: item.input } });
      break;
    }
  }
  if (!hasMessage && toolCalls.length === 0 && reasoning.length === 0) return [];
  // A turn carrying reasoning or tool calls with no text spells its content as
  // null; a turn with neither is an explicitly empty message and keeps ''.
  return [{
    role: 'assistant',
    content: text.length === 0 && (toolCalls.length > 0 || reasoning.length > 0) ? null : concatTextValues(...text),
    ...(refusals.length === 0 ? {} : { refusal: concatTextValues(...refusals) }),
    ...(reasoning.length === 0 ? {} : { reasoning_text: concatTextValues(...reasoning) }),
    ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
  }];
};

// Chat Completions requires `tool` messages answering an assistant turn's
// `tool_calls` to follow it contiguously, so every `tool_result` response
// (`tool` or legacy `function`) is emitted before any lifted attachments or
// interleaved user/system/developer messages.
// https://github.com/openai/openai-cookbook/blob/0aaed0f1d32f83a43732c9cc23283a037a801782/examples/How_to_call_functions_with_chat_models.ipynb#L879
const clientMessages = (
  items: readonly IRInputClientItemWithCallIds[],
  legacyCallNames: ReadonlyMap<IRInputToolResultItemWithCallId, string>,
  toolResultMedia: TranslateOptions['openaiChatCompletionsToolResultMedia'],
): OpenAIChatCompletionsMessageEx<TextValue>[] => {
  const toolMessages: OpenAIChatCompletionsMessageEx<TextValue>[] = [];
  const liftedAttachments: OpenAIChatCompletionsUserContentPart<TextValue>[] = [];
  const trailingMessages: OpenAIChatCompletionsMessageEx<TextValue>[] = [];
  for (const item of items) {
    if (item.type === 'tool_result') {
      // Legacy `function` messages only admit string content; modern `tool`
      // messages honor `toolResultMedia: 'inline'` when enabled.
      const legacyCallName = legacyCallNames.get(item);
      const projected = openaiChatCompletionsToolResultContent(
        item.call_id,
        item.output,
        legacyCallName === undefined && toolResultMedia === 'inline',
      );
      liftedAttachments.push(...projected.lifted);
      toolMessages.push(legacyCallName === undefined
        ? { role: 'tool', tool_call_id: item.call_id, content: projected.content }
        : { role: 'function', name: legacyCallName, content: projected.content as TextValue });
      continue;
    }
    if (item.type === 'message' && item.role === 'user') {
      trailingMessages.push({ role: 'user', content: userContent(item) });
      continue;
    }
    trailingMessages.push({
      role: item.type === 'instruction' ? 'system' : item.role,
      content: item.content.length === 1
        ? item.content[0].text
        : item.content.length === 0
          ? ''
          : item.content.map(part => ({ type: 'text' as const, text: part.text })),
    });
  }
  return [
    ...toolMessages,
    ...(liftedAttachments.length === 0 ? [] : [{ role: 'user' as const, content: liftedAttachments }]),
    ...trailingMessages,
  ];
};

export const openaiChatCompletionsConversationFromIR = (
  turns: readonly IRInputTurnWithCallIds[],
  legacyCallNames: ReadonlyMap<IRInputToolResultItemWithCallId, string>,
  toolResultMedia?: TranslateOptions['openaiChatCompletionsToolResultMedia'],
): OpenAIChatCompletionsMessageEx<TextValue>[] => turns.flatMap(turn => turn.kind === 'assistant'
  ? assistantMessage(turn.items)
  : clientMessages(turn.items, legacyCallNames, toolResultMedia));

// OpenAI's strict-mode validators reject an object schema without `properties`,
// which is a target-side constraint rather than something the IR states.
const normalizeParameters = (schema: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  schema.type === 'object' && schema.properties === undefined
    ? { ...schema, properties: {} }
    : schema as Record<string, unknown>;

const toolFromIR = (tool: IRInputTool): OpenAIChatCompletionsTool => {
  if (tool.type === 'custom') {
    const format = requireKnownCustomToolFormat(tool.format);
    return {
      type: 'custom',
      custom: {
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        ...(format === undefined ? {} : {
          format: format.type === 'grammar'
            ? { type: 'grammar', grammar: { definition: format.definition, syntax: format.syntax } }
            : { type: 'text' },
        }),
      },
    };
  }
  return {
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      ...(tool.parameters === undefined ? {} : { parameters: normalizeParameters(tool.parameters) }),
      // Keep omitted strictness absent so the Chat target applies its own default.
      ...(tool.strict === undefined ? {} : { strict: tool.strict }),
    },
  };
};

const toolChoiceFromIR = (choice: IRInputToolChoice): NonNullable<OpenAIChatCompletionsPayloadEx['tool_choice']> => {
  if (typeof choice === 'string') return choice;
  if (choice.type === 'allowed_tools') return {
    type: 'allowed_tools',
    allowed_tools: {
      mode: choice.mode,
      tools: choice.tools.map(tool => tool.type === 'custom'
        ? { type: 'custom', custom: { name: tool.name } }
        : { type: 'function', function: { name: tool.name } }),
    },
  };
  return choice.type === 'custom'
    ? { type: 'custom', custom: { name: choice.name } }
    : { type: 'function', function: { name: choice.name } };
};

/**
 * Everything a Chat Completions request states except its messages.
 *
 * The conversation is written separately because a trip interleaves it with the
 * assistant turns a sidecar already resolved, so only this half is computed once
 * per payload.
 */
export const openaiChatCompletionsHeaderFromIR = (
  request: IRInputRequestHeader,
  budgetToEffortThresholds?: BudgetToEffortThresholds,
): Omit<OpenAIChatCompletionsPayloadEx, 'messages'> => {
  const tools = request.tools;
  const choice = tools === undefined || tools.length === 0 ? request.tool_choice === 'required' ? 'required' : undefined : request.tool_choice;
  return {
    ...openaiChatCompletionsSettingsFromIR(request.settings, budgetToEffortThresholds),
    // A trip guarantees a streaming request; a request that says otherwise
    // cannot be carried by this side at all.
    stream: requireStreaming(request.settings),
    // Request final usage; optional `continuous_usage_stats` is attached by the
    // target pipeline when enabled for the upstream/model.
    // https://platform.openai.com/docs/api-reference/chat/create
    stream_options: { include_usage: true } as OpenAIChatCompletionsStreamOptionsEx,
    ...(tools === undefined || tools.length === 0 ? {} : { tools: tools.map(toolFromIR) }),
    ...(choice === undefined ? {} : { tool_choice: toolChoiceFromIR(choice) }),
  };
};

/** A numeric budget approximates effort only when the caller supplied no level. */
const chatReasoningEffort = (
  settings: IRInputSettings,
  budgetToEffortThresholds?: BudgetToEffortThresholds,
): string | undefined =>
  settings.reasoning_effort
  ?? (settings.reasoning_budget === undefined ? undefined : reasoningEffortForBudget(settings.reasoning_budget, budgetToEffortThresholds));

export const openaiChatCompletionsSettingsFromIR = (
  settings: IRInputSettings,
  budgetToEffortThresholds?: BudgetToEffortThresholds,
): Partial<OpenAIChatCompletionsPayloadEx> => {
  const ceiling = settings.max_output_tokens !== undefined ? settings.max_output_tokens : settings.max_visible_output_tokens;
  const format = settings.output_format;
  const reasoningEffort = chatReasoningEffort(settings, budgetToEffortThresholds);

  return {
    // OpenAI replaces the deprecated `max_tokens` with `max_completion_tokens`,
    // and compatible upstreams reject a request that carries both spellings.
    // A target that only reads the legacy field renames this one at its own
    // provider boundary.
    // https://github.com/openai/openai-node/blob/61539248cbe04665de68a71e6fd878127ae4db87/src/resources/chat/completions/completions.ts
    ...(ceiling === undefined ? {} : { max_completion_tokens: ceiling }),
    ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }),
    ...(settings.top_p === undefined ? {} : { top_p: settings.top_p }),
    ...(settings.stop === undefined ? {} : { stop: [...settings.stop] }),
    ...(settings.seed === undefined ? {} : { seed: settings.seed }),
    ...(settings.metadata === undefined ? {} : { metadata: settings.metadata === null ? null : { ...settings.metadata } }),
    ...(settings.store === undefined ? {} : { store: settings.store }),
    ...(settings.service_tier === undefined ? {} : { service_tier: settings.service_tier }),
    ...(settings.parallel_tool_calls == null ? {} : { parallel_tool_calls: settings.parallel_tool_calls }),
    ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
    ...(settings.prompt_cache_key === undefined ? {} : { prompt_cache_key: settings.prompt_cache_key }),
    ...(settings.prompt_cache_retention === undefined ? {} : { prompt_cache_retention: settings.prompt_cache_retention }),
    ...(settings.prompt_cache_options === undefined ? {} : { prompt_cache_options: { ...settings.prompt_cache_options } }),
    ...(settings.safety_identifier === undefined ? {} : { safety_identifier: settings.safety_identifier }),
    ...(settings.user === undefined ? {} : { user: settings.user }),
    ...(settings.logprobs === undefined ? {} : { logprobs: settings.logprobs }),
    ...(settings.top_logprobs === undefined ? {} : { top_logprobs: settings.top_logprobs }),
    ...(settings.verbosity === undefined ? {} : { verbosity: settings.verbosity }),
    ...(settings.choice_count === undefined ? {} : { n: settings.choice_count }),
    ...(settings.presence_penalty === undefined ? {} : { presence_penalty: settings.presence_penalty }),
    ...(settings.frequency_penalty === undefined ? {} : { frequency_penalty: settings.frequency_penalty }),
    ...(format === undefined
      ? {}
      : format.type === 'json_schema'
        ? {
            response_format: {
              type: 'json_schema' as const,
              json_schema: {
                name: format.name ?? 'response',
                ...(format.description === undefined ? {} : { description: format.description }),
                ...(format.schema === undefined ? {} : { schema: format.schema }),
                ...(format.strict === undefined ? {} : { strict: format.strict }),
              },
            },
          }
        : { response_format: { type: format.type } }),
  };
};
