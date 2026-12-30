import type { RestoredAssistantTurn } from '../../../composition/reading.ts';
import type { IRInputAssistantItemWithCallIds, IRInputToolResultItemWithCallId, IRInputTurnWithCallIds } from '../../../composition/request/call-ids.ts';
import { requireStreaming } from '../../../ir/input/streaming.ts';
import type {
  IRInputClientItem,
  IRInputDocument,
  IRInputMedia,
  IRInputOutputFormat,
  IRInputRequestHeader,
  IRInputSettings,
  IRInputTool,
  IRInputToolChoice,
} from '../../../ir/input/types.ts';
import { buildCustomToolInputSchema } from '../../../shared/custom-tool.ts';
import { isDataURL, parseDataURL } from '../../../shared/data-url.ts';
import { DOCUMENT_CLOSE_TAG, documentImage, documentOpening } from '../../../shared/document.ts';
import { TranslateInputException } from '../../../shared/input-error.ts';
import { isPlainJSONObject } from '../../../shared/json/object.ts';
import {
  budgetForReasoningEffort,
  reasoningEffortForBudget,
  type BudgetToEffortThresholds,
} from '../../../shared/reasoning-budget.ts';
import type { TranslateOptions } from '../../../types.ts';
import { generateContentServiceTierFromIR } from '../service-tier.ts';
import type { GeminiGenerateContentInputAssistantTurn } from './assistant-turn.ts';
import {
  concatTextValues,
  isLazyText,
  isTextValue,
  isTextValueNonEmpty,
  parseJSONWithRawNumbers,
  readFiniteJsonNumber,
  type TextValue,
} from '@floway-dev/json-shared';
import type {
  GeminiGenerateContentBlob,
  GeminiGenerateContentContent,
  GeminiGenerateContentFunctionDeclaration,
  GeminiGenerateContentFunctionResponsePart,
  GeminiGenerateContentGenerationConfig,
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
  GeminiGenerateContentThinkingConfig,
  GeminiGenerateContentToolConfig,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

export interface GeminiGenerateContentMatchedCall {
  readonly name: string;
  readonly wireId?: string;
  readonly order: number;
}

type GeminiGenerateContentToolResultLookup = ReadonlyMap<IRInputToolResultItemWithCallId, GeminiGenerateContentMatchedCall>;

const DEFAULT_BINARY_MEDIA_TYPE = 'application/octet-stream';

const inlineBlob = (data: TextValue, mediaType: string | undefined): GeminiGenerateContentBlob<TextValue> => ({
  mimeType: mediaType ?? DEFAULT_BINARY_MEDIA_TYPE,
  data,
});

const dataURLPart = (value: TextValue): GeminiGenerateContentPart<TextValue> => {
  const parsed = parseDataURL(value);
  return { inlineData: inlineBlob(parsed.data, parsed.media_type) };
};

const mediaPart = (media: IRInputMedia): GeminiGenerateContentPart<TextValue> => {
  switch (media.source_kind) {
  case 'url':
    return isDataURL(media.url)
      ? dataURLPart(media.url)
      : {
          fileData: {
            ...(media.media_type === undefined ? {} : { mimeType: media.media_type }),
            fileUri: media.url,
          },
        };
  case 'data':
    return isDataURL(media.data) ? dataURLPart(media.data) : { inlineData: inlineBlob(media.data, undefined) };
  case 'base64':
    return { inlineData: inlineBlob(media.data, media.media_type) };
  case 'file':
    // A file id names an object in the source vendor's file store; GenerateContent
    // `fileData.fileUri` cannot resolve it.
    throw new TranslateInputException('Cannot translate a file id reference to Gemini GenerateContent; send the content inline or by URL.');
  }
};

const documentParts = (document: IRInputDocument): GeminiGenerateContentPart<TextValue>[] => {
  const source = document.source;
  const content: GeminiGenerateContentPart<TextValue>[] = source.source_kind === 'media'
    ? [mediaPart(source.media)]
    : source.source_kind === 'text'
      ? [{ text: source.text }]
      : source.content.map(part => part.type === 'text'
          ? { text: part.text }
          : mediaPart(documentImage(part)));
  return [{ text: documentOpening(document) }, ...content, { text: DOCUMENT_CLOSE_TAG }];
};

const parseFunctionCallArguments = (argumentsJson: string): Record<string, unknown> => {
  if (argumentsJson.trim() === '') return {};
  try {
    const parsed = parseJSONWithRawNumbers(argumentsJson);
    if (parsed === null) return {};
    return isPlainJSONObject(parsed) ? parsed : { raw_arguments: argumentsJson };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { raw_arguments: argumentsJson };
  }
};

// GenerateContent `FunctionResponse.response` must be a JSON object (`google.protobuf.Struct`).
// Plain-object tool outputs pass through directly (matching `as-source/input-to.ts`,
// which serializes `response` with `JSON.stringify`); non-object outputs and
// error flags use Google's documented `output` / `error` keys. Callers targeting
// Gemini unspill `LazyText` tool-result text before this boundary so JSON-object
// outputs parse identically across turns.
// https://ai.google.dev/api/caching#FunctionResponse
const wrapFunctionResponseText = (text: TextValue, isError: boolean): Record<string, unknown> => {
  if (isLazyText(text)) {
    throw new TypeError('Gemini functionResponse tool output contains spilled LazyText; unspill before writing');
  }
  try {
    const parsed = parseJSONWithRawNumbers(text);
    if (isPlainJSONObject(parsed)) {
      if (!isError) return parsed;
      return 'error' in parsed ? parsed : { error: parsed };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return isError ? { error: text } : { output: text };
};

interface BuiltToolResult {
  readonly responsePart: GeminiGenerateContentPart<TextValue>;
  readonly liftedParts: readonly GeminiGenerateContentPart<TextValue>[];
  readonly order: number;
}

// Keep `functionResponse` parts contiguous in their own user turn: inline
// images/files fit inside `functionResponse.parts`, whereas documents and URL
// references are lifted intact into the following user turn so `<document>`
// envelopes stay unbroken.
const buildToolResult = (
  item: IRInputToolResultItemWithCallId,
  matchedToolResults: GeminiGenerateContentToolResultLookup,
): BuiltToolResult => {
  const matched = matchedToolResults.get(item)!;
  const isError = item.is_error === true;
  let response: Record<string, unknown>;
  const inlineParts: GeminiGenerateContentFunctionResponsePart<TextValue>[] = [];
  let liftedParts: GeminiGenerateContentPart<TextValue>[] = [];
  if (isTextValue(item.output)) {
    response = wrapFunctionResponseText(item.output, isError);
  } else {
    const texts: TextValue[] = [];
    const rawLiftedParts: GeminiGenerateContentPart<TextValue>[] = [];
    const liftedKinds = new Set<'image' | 'file' | 'audio' | 'document'>();
    for (const part of item.output) {
      switch (part.type) {
      case 'text':
        texts.push(part.text);
        break;
      case 'image':
      case 'file':
      case 'audio': {
        const converted = mediaPart(part.type === 'image' ? part.image : part.type === 'file' ? part.file : part.audio);
        if (converted.inlineData !== undefined) {
          inlineParts.push({ inlineData: converted.inlineData });
        } else {
          liftedKinds.add(part.type);
          rawLiftedParts.push(converted);
        }
        break;
      }
      case 'document':
        liftedKinds.add('document');
        rawLiftedParts.push(...documentParts(part.document));
        break;
      }
    }

    let liftedPlaceholder = '';
    if (rawLiftedParts.length > 0) {
      const [noun, verb] = liftedKinds.size > 1
        ? ['Attachments', 'are']
        : liftedKinds.has('image')
          ? ['Image output', 'is']
          : liftedKinds.has('file')
            ? ['File output', 'is']
            : liftedKinds.has('audio')
              ? ['Audio output', 'is']
              : ['Document output', 'is'];
      liftedPlaceholder = `${noun} ${verb} attached in the following user content.`;
      liftedParts = [
        { text: `${noun} from tool call ${matched.wireId ?? matched.name}:` },
        ...rawLiftedParts,
      ];
    }

    const joinedText = concatTextValues(...texts);
    response = isTextValueNonEmpty(joinedText)
      ? wrapFunctionResponseText(joinedText, isError)
      : isError ? { error: liftedPlaceholder } : { output: liftedPlaceholder };
  }

  return {
    responsePart: {
      functionResponse: {
        ...(matched.wireId === undefined ? {} : { id: matched.wireId }),
        name: matched.name,
        response,
        ...(inlineParts.length > 0 ? { parts: inlineParts } : {}),
      },
    },
    liftedParts,
    order: matched.order,
  };
};

const userMessageParts = (item: Extract<IRInputClientItem, { type: 'message'; role: 'user' }>): GeminiGenerateContentPart<TextValue>[] => {
  const parts: GeminiGenerateContentPart<TextValue>[] = [];
  for (const part of item.content) {
    switch (part.type) {
    case 'text':
      parts.push({ text: part.text });
      break;
    case 'image':
      parts.push(mediaPart(part.image));
      break;
    case 'file':
      parts.push(mediaPart(part.file));
      break;
    case 'document':
      parts.push(...documentParts(part.document));
      break;
    case 'audio':
      parts.push(mediaPart(part.audio));
      break;
    }
  }
  return parts.length === 0 ? [{ text: '' }] : parts;
};

// Sentinel thoughtSignature documented by Google for migrated or synthetic functionCall parts
// in multi-turn conversations (attached only to the first functionCall in a turn).
// https://ai.google.dev/gemini-api/docs/thought-signatures
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

type NormalizedContent = GeminiGenerateContentContent<TextValue> & { role: 'user' | 'model'; parts: GeminiGenerateContentPart<TextValue>[] };

const assistantParts = (
  items: readonly IRInputAssistantItemWithCallIds[],
  hasPriorFunctionCall: boolean,
  missingThoughtSignature: TranslateOptions['geminiGenerateContentMissingThoughtSignature'],
): GeminiGenerateContentPart<TextValue>[] => {
  const parts: GeminiGenerateContentPart<TextValue>[] = [];
  let sawFunctionCall = hasPriorFunctionCall;
  const attachSkipSentinel = missingThoughtSignature !== 'omit';

  for (const item of items) {
    switch (item.type) {
    case 'message':
      if (item.content.length === 0) {
        parts.push({ text: '' });
      } else {
        for (const part of item.content) {
          parts.push(part.type === 'text' ? { text: part.text } : { text: part.refusal });
        }
      }
      break;
    case 'reasoning':
      // Readable reasoning from a non-sidecar turn has no GenerateContent `thoughtSignature`;
      // omit it without inventing a signature.
      break;
    case 'function_call':
    case 'custom_tool_call': {
      const part: GeminiGenerateContentPart<TextValue> = {
        functionCall: {
          id: item.call_id,
          name: item.name,
          // `FunctionCall.args` is a `google.protobuf.Struct`; always emit an explicit object
          // so downstream JSON relays never forward a missing/null field.
          // https://github.com/googleapis/googleapis/blob/bc7e3baa28fbb223fa93782e130260fab8205bfc/google/ai/generativelanguage/v1beta/content.proto
          args: item.type === 'custom_tool_call'
            ? { input: item.input }
            : item.arguments === undefined ? {} : parseFunctionCallArguments(item.arguments),
        },
        ...(sawFunctionCall || !attachSkipSentinel ? {} : { thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR }),
      };
      sawFunctionCall = true;
      parts.push(part);
      break;
    }
    }
  }

  return parts;
};

const appendModelContent = (
  contents: NormalizedContent[],
  parts: readonly GeminiGenerateContentPart<TextValue>[],
): void => {
  const last = contents.at(-1);
  if (last?.role === 'model') {
    last.parts.push(...parts);
    return;
  }
  contents.push({ role: 'model', parts: [...parts] });
};

const buildConversation = (
  turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<GeminiGenerateContentInputAssistantTurn<TextValue>>)[],
  matchedToolResults: GeminiGenerateContentToolResultLookup,
  missingThoughtSignature: TranslateOptions['geminiGenerateContentMissingThoughtSignature'],
): { readonly systemParts: GeminiGenerateContentPart<TextValue>[]; readonly contents: NormalizedContent[] } => {
  const systemParts: GeminiGenerateContentPart<TextValue>[] = [];
  const contents: NormalizedContent[] = [];
  let hoisting = true;
  let pendingEmptyModelBoundary = false;

  const flushEmptyModelBoundary = (): void => {
    if (!pendingEmptyModelBoundary) return;
    pendingEmptyModelBoundary = false;
    // Non-sidecar reasoning-only or empty model turns have no wireable content;
    // emit an empty text part so surrounding user turns do not merge.
    appendModelContent(contents, [{ text: '' }]);
  };

  const appendModelParts = (parts: readonly GeminiGenerateContentPart<TextValue>[]): void => {
    if (parts.length > 0) {
      pendingEmptyModelBoundary = false;
      appendModelContent(contents, parts);
    } else if (contents.at(-1)?.role !== 'model') {
      pendingEmptyModelBoundary = true;
    }
  };

  for (const piece of turns) {
    if (piece.kind === 'restored') {
      hoisting = false;
      appendModelParts(piece.turn.flatMap(entry => entry.parts));
      continue;
    }
    if (piece.kind === 'assistant') {
      hoisting = false;
      const last = contents.at(-1);
      const hasPriorFunctionCall = last?.role === 'model' && last.parts.some(part => part.functionCall !== undefined);
      appendModelParts(assistantParts(piece.items, hasPriorFunctionCall, missingThoughtSignature));
      continue;
    }

    const toolResults: BuiltToolResult[] = [];
    const userParts: GeminiGenerateContentPart<TextValue>[] = [];
    for (const item of piece.items) {
      if (item.type === 'tool_result') {
        hoisting = false;
        toolResults.push(buildToolResult(item, matchedToolResults));
        continue;
      }
      if (item.type === 'instruction' || (item.type === 'message' && item.role !== 'user')) {
        // GenerateContent `contents` only admits `'user'` and `'model'` roles; non-hoisted
        // instruction/system/developer items lower inline into user text parts.
        (hoisting ? systemParts : userParts).push(...item.content.flatMap(part => (!isTextValueNonEmpty(part.text) ? [] : [{ text: part.text }])));
        if (item.type === 'instruction') hoisting = false;
        continue;
      }
      hoisting = false;
      userParts.push(...userMessageParts(item));
    }
    if (toolResults.length === 0 && userParts.length === 0) continue;
    flushEmptyModelBoundary();
    const ordered = toolResults.toSorted((a, b) => a.order - b.order);
    const responseParts = ordered.map(entry => entry.responsePart);
    const trailingParts = [
      ...ordered.flatMap(entry => entry.liftedParts),
      ...userParts,
    ];
    // Gemini 3.5+/3.8+ rejects trailing user turns that mix `functionResponse`
    // with sibling text/media parts ("Requests ending with a model turn are not
    // supported."). Emit tool responses in their own user turn and any lifted
    // attachments or following user parts in a separate user turn.
    // https://github.com/farion1231/cc-switch/issues/8988
    if (responseParts.length > 0) contents.push({ role: 'user', parts: responseParts });
    if (trailingParts.length > 0) contents.push({ role: 'user', parts: trailingParts });
  }

  return { systemParts, contents };
};

const toolFromIR = (tool: IRInputTool): GeminiGenerateContentFunctionDeclaration => {
  const schema = tool.type === 'function'
    ? tool.parameters
    : buildCustomToolInputSchema(tool.format);
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(schema === undefined ? {} : { parametersJsonSchema: schema }),
  };
};

// Inverse of `toolsToIR` in `../as-source/input-to.ts`: `allowedFunctionNames` is
// paired with `ANY` (required) or `VALIDATED` (auto subset) while retaining all declarations.
// https://github.com/googleapis/googleapis/blob/bc7e3baa28fbb223fa93782e130260fab8205bfc/google/ai/generativelanguage/v1beta/content.proto
const toolConfigFromIR = (
  choice: IRInputToolChoice | undefined,
  tools: readonly IRInputTool[],
): GeminiGenerateContentToolConfig | undefined => {
  if (choice === undefined) return undefined;
  if (choice === 'auto') return tools.length === 0 ? undefined : { functionCallingConfig: { mode: 'AUTO' } };
  if (choice === 'none') return tools.length === 0 ? undefined : { functionCallingConfig: { mode: 'NONE' } };
  if (choice === 'required') return { functionCallingConfig: { mode: 'ANY' } };
  if (choice.type === 'allowed_tools') {
    if (tools.length === 0 && choice.mode !== 'required') return undefined;
    if (choice.tools.length === 0) {
      if (choice.mode === 'auto') return { functionCallingConfig: { mode: 'NONE' } };
      throw new TranslateInputException('Gemini GenerateContent cannot require a tool call from an empty allowed_tools list.');
    }
    const permitted = new Set(choice.tools.map(selector => `${selector.type}:${selector.name}`));
    if (permitted.size === tools.length && tools.every(tool => permitted.has(`${tool.type}:${tool.name}`))) {
      return { functionCallingConfig: { mode: choice.mode === 'required' ? 'ANY' : 'AUTO' } };
    }
    return {
      functionCallingConfig: {
        mode: choice.mode === 'required' ? 'ANY' : 'VALIDATED',
        allowedFunctionNames: [...new Set(choice.tools.map(selector => selector.name))],
      },
    };
  }
  return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.name] } };
};

// Inverse of `geminiGenerateContentReasoningEffortToIR` in `../as-source/input-to.ts`.
// https://ai.google.dev/api/generate-content#ThinkingLevel
const thinkingLevelFromEffort = (effort: string): string => {
  switch (effort) {
  case 'minimal': return 'MINIMAL';
  case 'low': return 'LOW';
  case 'medium': return 'MEDIUM';
  case 'high': return 'HIGH';
  case 'xhigh': return 'XHIGH';
  case 'max': return 'MAX';
  default: return effort;
  }
};

// GenerateContent rejects setting `thinkingBudget` and `thinkingLevel` simultaneously.
// In `auto` mode, explicit numeric budgets take `thinkingBudget`, explicit
// effort uses `thinkingLevel` (including `thinking: { type: 'adaptive' }` with
// explicit `output_config.effort`), and bare dynamic thinking falls back to `-1`.
// `budget` and `level` override the output control style for Gemini 2.5 vs 3.
// https://ai.google.dev/api/generate-content#ThinkingConfig
const thinkingConfigFromSettings = (
  settings: IRInputSettings,
  style: TranslateOptions['geminiGenerateContentThinkingControlStyle'] = 'auto',
  budgetToEffortThresholds?: BudgetToEffortThresholds,
): GeminiGenerateContentThinkingConfig | undefined => {
  const includeThoughts = settings.reasoning_summary === undefined ? undefined : settings.reasoning_summary !== 'omitted';
  const budgetIsZero = settings.reasoning_budget !== undefined && readFiniteJsonNumber(settings.reasoning_budget) === 0;
  const effort = settings.reasoning_effort;

  if (style === 'budget') {
    if (budgetIsZero || effort === 'none') return { thinkingBudget: 0 };
    if (settings.reasoning_budget !== undefined) {
      return { thinkingBudget: settings.reasoning_budget, includeThoughts: includeThoughts ?? true };
    }
    if (effort !== undefined) {
      return {
        thinkingBudget: budgetForReasoningEffort(effort, budgetToEffortThresholds),
        includeThoughts: includeThoughts ?? true,
      };
    }
    if (settings.reasoning_budget_dynamic === true) {
      return { thinkingBudget: -1, includeThoughts: includeThoughts ?? true };
    }
    return includeThoughts === undefined ? undefined : { includeThoughts };
  }

  if (style === 'level') {
    if (budgetIsZero || effort === 'none') return { thinkingBudget: 0 };
    if (effort !== undefined) {
      return {
        thinkingLevel: thinkingLevelFromEffort(effort),
        includeThoughts: includeThoughts ?? true,
      };
    }
    if (settings.reasoning_budget !== undefined) {
      const mapped = reasoningEffortForBudget(settings.reasoning_budget, budgetToEffortThresholds);
      if (mapped === 'none') return { thinkingBudget: 0 };
      return {
        thinkingLevel: thinkingLevelFromEffort(mapped),
        includeThoughts: includeThoughts ?? true,
      };
    }
    if (settings.reasoning_budget_dynamic === true) {
      return { includeThoughts: includeThoughts ?? true };
    }
    return includeThoughts === undefined ? undefined : { includeThoughts };
  }

  if (settings.reasoning_budget !== undefined) {
    return budgetIsZero
      ? { thinkingBudget: 0 }
      : { thinkingBudget: settings.reasoning_budget, includeThoughts: includeThoughts ?? true };
  }
  if (effort !== undefined) {
    if (effort === 'none') return { thinkingBudget: 0 };
    return {
      thinkingLevel: thinkingLevelFromEffort(effort),
      includeThoughts: includeThoughts ?? true,
    };
  }
  if (settings.reasoning_budget_dynamic === true) {
    return { thinkingBudget: -1, includeThoughts: includeThoughts ?? true };
  }
  if (includeThoughts !== undefined) {
    return { includeThoughts };
  }
  return undefined;
};

const outputFormatConfig = (format: IRInputOutputFormat | undefined): Partial<GeminiGenerateContentGenerationConfig> => {
  if (format?.type === 'json_schema') {
    if (format.schema === undefined) {
      throw new TranslateInputException('Cannot translate json_schema response format without a schema.');
    }
    return { responseMimeType: 'application/json', responseJsonSchema: format.schema };
  }
  return format?.type === 'json_object' ? { responseMimeType: 'application/json' } : {};
};

const generationConfigFromIR = (
  settings: IRInputSettings,
  thinkingControlStyle?: TranslateOptions['geminiGenerateContentThinkingControlStyle'],
  budgetToEffortThresholds?: BudgetToEffortThresholds,
): GeminiGenerateContentGenerationConfig | undefined => {
  const ceiling = settings.max_output_tokens ?? settings.max_visible_output_tokens;
  const thinkingConfig = thinkingConfigFromSettings(settings, thinkingControlStyle, budgetToEffortThresholds);

  const config: GeminiGenerateContentGenerationConfig = {
    ...(ceiling == null ? {} : { maxOutputTokens: ceiling }),
    ...(settings.temperature == null ? {} : { temperature: settings.temperature }),
    ...(settings.top_p == null ? {} : { topP: settings.top_p }),
    ...(settings.top_k === undefined ? {} : { topK: settings.top_k }),
    ...(settings.stop === undefined ? {} : { stopSequences: [...settings.stop] }),
    ...(settings.seed === undefined ? {} : { seed: settings.seed }),
    ...(settings.choice_count === undefined ? {} : { candidateCount: settings.choice_count }),
    ...(settings.presence_penalty == null ? {} : { presencePenalty: settings.presence_penalty }),
    ...(settings.frequency_penalty == null ? {} : { frequencyPenalty: settings.frequency_penalty }),
    // GenerateContent rejects `generationConfig.logprobs` unless `responseLogprobs` is true,
    // and OpenAI Responses sets `logprobs: false` whenever `include` omits logprobs.
    // https://ai.google.dev/api/generate-content#GenerationConfig
    ...(settings.logprobs === true
      ? {
          responseLogprobs: true,
          ...(settings.top_logprobs == null ? {} : { logprobs: settings.top_logprobs }),
        }
      : {}),
    ...outputFormatConfig(settings.output_format),
    ...(thinkingConfig === undefined ? {} : { thinkingConfig }),
  };

  return Object.keys(config).length === 0 ? undefined : config;
};

export interface GeminiGenerateContentPayloadOptions {
  readonly budgetToEffortThresholds?: BudgetToEffortThresholds | undefined;
  readonly thinkingControlStyle?: TranslateOptions['geminiGenerateContentThinkingControlStyle'];
  readonly missingThoughtSignature?: TranslateOptions['geminiGenerateContentMissingThoughtSignature'];
}

export const geminiGenerateContentPayloadFromIR = (
  request: IRInputRequestHeader,
  turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<GeminiGenerateContentInputAssistantTurn<TextValue>>)[],
  matchedToolResults: GeminiGenerateContentToolResultLookup,
  options: GeminiGenerateContentPayloadOptions = {},
): GeminiGenerateContentPayload<TextValue> => {
  requireStreaming(request.settings);
  const declaredTools = request.tools ?? [];
  const declarations = declaredTools.map(toolFromIR);
  const tools: GeminiGenerateContentToolGroup[] | undefined = declarations.length === 0
    ? undefined
    : [{ functionDeclarations: declarations }];
  const toolConfig = toolConfigFromIR(request.tool_choice, declaredTools);
  const generationConfig = generationConfigFromIR(
    request.settings,
    options.thinkingControlStyle,
    options.budgetToEffortThresholds,
  );
  // Omit `auto` since GenerateContent has no matching service tier value.
  const serviceTier = request.settings.service_tier === 'auto' ? undefined : generateContentServiceTierFromIR(request.settings.service_tier);
  const { systemParts, contents } = buildConversation(turns, matchedToolResults, options.missingThoughtSignature);

  return {
    ...(systemParts.length === 0 ? {} : { systemInstruction: { parts: systemParts } }),
    contents,
    ...(tools === undefined ? {} : { tools }),
    ...(toolConfig === undefined ? {} : { toolConfig }),
    ...(generationConfig === undefined ? {} : { generationConfig }),
    ...(serviceTier === undefined ? {} : { serviceTier }),
  };
};
