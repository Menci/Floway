import { memoizedDataUrlCompressor } from '../../../common/lib/image-compression.ts';
import { openAIResponsesChatImageCaps } from '../../../common/lib/image-size.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesInputContent,
  OpenAIResponsesInputImage,
  OpenAIResponsesOutputRefusal,
  OpenAIResponsesTool,
  OpenAIResponsesToolChoice,
  OpenAIResponsesToolOutputContent,
} from '@floway-dev/protocols/openai-responses';
import { isBase64ImageDataUrl } from '@floway-dev/upstream';

const isRecordObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fillToolDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool =>
  isRecordObject(tool) && tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

const mapToolsArray = (
  tools: readonly OpenAIResponsesTool[],
  transform: (tool: OpenAIResponsesTool) => OpenAIResponsesTool,
): OpenAIResponsesTool[] | null => {
  let changed = false;
  const next = tools.map(tool => {
    const updated = transform(tool);
    if (updated !== tool) changed = true;
    return updated;
  });
  return changed ? next : null;
};

/**
 * Some Copilot data planes reject empty namespace descriptions permitted by
 * the current OpenAI schema. Fill empty namespace descriptions across both
 * top-level `tools` and input-carried tool declarations (`additional_tools`,
 * `tool_search_output`).
 *
 * References:
 * - https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
 * - https://github.com/caozhiyuan/copilot-api/issues/345
 * - https://github.com/engineersamuel/copilot-proxy-rs/commit/1c23d7237bd1bd7c24045d0d426412851bfd57f6
 */
export const fillEmptyNamespaceDescriptions = <
  TPayload extends {
    input: CanonicalOpenAIResponsesInputItem[];
    tools?: OpenAIResponsesTool[] | null;
  },
>(payload: TPayload): TPayload => {
  let inputChanged = false;
  const nextInput = payload.input.map(item => {
    if (!isRecordObject(item) || (item.type !== 'additional_tools' && item.type !== 'tool_search_output')) return item;
    if (!Array.isArray(item.tools)) return item;
    const nextTools = mapToolsArray(item.tools, fillToolDescription);
    if (nextTools === null) return item;
    inputChanged = true;
    return { ...item, tools: nextTools };
  });

  const nextTopTools = Array.isArray(payload.tools)
    ? mapToolsArray(payload.tools, fillToolDescription)
    : null;

  if (!inputChanged && nextTopTools === null) return payload;
  return {
    ...payload,
    ...(inputChanged ? { input: nextInput } : {}),
    ...(nextTopTools === null ? {} : { tools: nextTopTools }),
  };
};

/**
 * Copilot rejects any request-side `service_tier` value with HTTP 400
 * `{"code":"unsupported_value","param":"service_tier"}`. Fast-lane routing is
 * expressed via the `-fast` raw model id instead, so strip `service_tier`
 * after variant selection.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/f7835a44f06976cab874700e4d94a5f5c0379369
 * - https://platform.openai.com/docs/api/reference/responses/create
 */
export const stripServiceTier = <TPayload extends { service_tier?: unknown }>(payload: TPayload): TPayload => {
  if (!('service_tier' in payload)) return payload;
  const { service_tier: _dropped, ...rest } = payload;
  return rest as TPayload;
};

export const stripCompactStore = (
  payload: CanonicalOpenAIResponsesCompactPayload,
): CanonicalOpenAIResponsesCompactPayload => {
  if (!('store' in payload)) return payload;
  const { store: _dropped, ...rest } = payload;
  return rest;
};

const isImageGenerationTool = (tool: OpenAIResponsesTool): boolean =>
  isRecordObject(tool) && tool.type === 'image_generation';

const isImageGenerationToolChoice = (choice: OpenAIResponsesToolChoice | null | undefined): boolean =>
  typeof choice === 'object' && choice !== null && choice.type === 'image_generation';

const hasSurvivingTools = (
  topTools: readonly OpenAIResponsesTool[] | null | undefined,
  input: readonly CanonicalOpenAIResponsesInputItem[],
): boolean => {
  if (Array.isArray(topTools) && topTools.length > 0) return true;
  return input.some(item =>
    isRecordObject(item)
    && (item.type === 'additional_tools' || item.type === 'tool_search_output')
    && Array.isArray(item.tools)
    && item.tools.length > 0);
};

/**
 * Filter public `image_generation` tools and selectors from Copilot OpenAI
 * Responses requests while preserving all unrelated tools in original order.
 *
 * References:
 * - https://developers.openai.com/api/docs/guides/tools-image-generation
 * - https://github.com/caozhiyuan/copilot-api/blob/5d37d5b1ac6566c935a5c26d046396ee5fa423cc/src/routes/responses/handler.ts#L187-L204
 */
export const stripImageGeneration = <
  TPayload extends CanonicalOpenAIResponsesPayload | CanonicalOpenAIResponsesCompactPayload,
>(payload: TPayload): TPayload => {
  const generateView = payload as CanonicalOpenAIResponsesPayload;
  let removedTool = false;
  let topToolsChanged = false;
  let nextTopTools: OpenAIResponsesTool[] | undefined | null = generateView.tools;
  let deleteTopTools = false;

  if (Array.isArray(generateView.tools)) {
    const filtered = generateView.tools.filter(tool => {
      const drop = isImageGenerationTool(tool);
      removedTool ||= drop;
      return !drop;
    });
    if (filtered.length !== generateView.tools.length) {
      topToolsChanged = true;
      if (filtered.length === 0) deleteTopTools = true;
      else nextTopTools = filtered;
    }
  }

  let inputChanged = false;
  const nextInput = payload.input.map(item => {
    if (!isRecordObject(item) || (item.type !== 'additional_tools' && item.type !== 'tool_search_output')) return item;
    if (!Array.isArray(item.tools)) return item;
    const filtered = item.tools.filter(tool => {
      const drop = isImageGenerationTool(tool);
      removedTool ||= drop;
      return !drop;
    });
    if (filtered.length === item.tools.length) return item;
    inputChanged = true;
    return { ...item, tools: filtered };
  });

  const effectiveTopTools = deleteTopTools ? undefined : nextTopTools;
  const effectiveInput = inputChanged ? nextInput : payload.input;

  let toolChoiceChanged = false;
  let deleteToolChoice = false;
  let nextToolChoice: OpenAIResponsesToolChoice | null | undefined = generateView.tool_choice;

  if (isImageGenerationToolChoice(generateView.tool_choice)) {
    toolChoiceChanged = true;
    if (!hasSurvivingTools(effectiveTopTools, effectiveInput)) deleteToolChoice = true;
    else nextToolChoice = 'none';
  } else if (
    typeof generateView.tool_choice === 'object'
    && generateView.tool_choice !== null
    && generateView.tool_choice.type === 'allowed_tools'
  ) {
    const allowed = generateView.tool_choice.tools.filter(tool => !isRecordObject(tool) || tool.type !== 'image_generation');
    if (allowed.length !== generateView.tool_choice.tools.length) {
      toolChoiceChanged = true;
      nextToolChoice = allowed.length === 0 && generateView.tool_choice.mode === 'auto'
        ? 'none'
        : { ...generateView.tool_choice, tools: allowed };
    }
  } else if (
    removedTool
    && generateView.tool_choice === 'required'
    && !hasSurvivingTools(effectiveTopTools, effectiveInput)
  ) {
    toolChoiceChanged = true;
    deleteToolChoice = true;
  }

  if (!topToolsChanged && !inputChanged && !toolChoiceChanged) return payload;

  const next = { ...payload } as Record<string, unknown>;
  if (inputChanged) next.input = nextInput;
  if (topToolsChanged) {
    if (deleteTopTools) delete next.tools;
    else next.tools = nextTopTools;
  }
  if (toolChoiceChanged) {
    if (deleteToolChoice) delete next.tool_choice;
    else next.tool_choice = nextToolChoice;
  }
  return next as TPayload;
};

// https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L75-L87
export const deriveResponsesInitiator = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
): 'user' | 'agent' => {
  const lastItem = input.at(-1);
  const role = isRecordObject(lastItem) ? (lastItem as { role?: unknown }).role : undefined;
  return lastItem !== undefined
    && (role === undefined || role === null || role === '' || role === 'assistant')
    ? 'agent'
    : 'user';
};

const itemHasImage = (item: CanonicalOpenAIResponsesInputItem): boolean => {
  if (!isRecordObject(item)) return false;
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output'
      ? item.output
      : undefined;
  return Array.isArray(content) && content.some(part => isRecordObject(part) && part.type === 'input_image');
};

// https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/lib/api-config.ts#L248-L258
// https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L176-L201
export const hasResponsesImage = (input: readonly CanonicalOpenAIResponsesInputItem[]): boolean =>
  input.some(itemHasImage);

type CompressibleImagePart = OpenAIResponsesInputImage & { image_url: string };

export const compressResponsesInlineImages = async <
  TPayload extends { input: CanonicalOpenAIResponsesInputItem[] },
>(
  payload: TPayload,
  modelId: string,
  processor: ImageProcessor,
): Promise<TPayload> => {
  const targets: CompressibleImagePart[] = [];
  for (const item of payload.input) {
    if (!isRecordObject(item)) continue;
    const parts = item.type === 'message'
      ? item.content
      : item.type === 'function_call_output' || item.type === 'custom_tool_call_output'
        ? item.output
        : undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!isRecordObject(part) || part.type !== 'input_image' || typeof part.image_url !== 'string') continue;
      if (!isBase64ImageDataUrl(part.image_url)) continue;
      targets.push(part as CompressibleImagePart);
    }
  }

  if (targets.length === 0) return payload;

  const compress = memoizedDataUrlCompressor(openAIResponsesChatImageCaps(modelId), processor);
  const compressedUrls = new Map<CompressibleImagePart, string>();
  await Promise.all(
    targets.map(async target => {
      compressedUrls.set(target, await compress(target.image_url));
    }),
  );

  const hasCompressedImage = (
    part: OpenAIResponsesInputContent | OpenAIResponsesOutputRefusal,
  ): part is CompressibleImagePart =>
    isRecordObject(part) && part.type === 'input_image' && compressedUrls.has(part as CompressibleImagePart);

  const rewriteParts = <
    TPart extends OpenAIResponsesInputContent | OpenAIResponsesOutputRefusal | OpenAIResponsesToolOutputContent,
  >(parts: TPart[]): TPart[] | null => {
    let partChanged = false;
    const next = parts.map(part => {
      if (!hasCompressedImage(part)) return part;
      const imageUrl = compressedUrls.get(part);
      if (imageUrl === undefined) throw new Error('Missing compressed OpenAI Responses image URL');
      if (part.image_url === imageUrl) return part;
      partChanged = true;
      return { ...part, image_url: imageUrl } as TPart;
    });
    return partChanged ? next : null;
  };

  let changed = false;
  const nextInput = payload.input.map(item => {
    if (!isRecordObject(item)) return item;
    if (item.type === 'message' && Array.isArray(item.content)) {
      const content = rewriteParts(item.content);
      if (content === null) return item;
      changed = true;
      return { ...item, content } as CanonicalOpenAIResponsesInputItem;
    }
    if ((item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output)) {
      const output = rewriteParts(item.output);
      if (output === null) return item;
      changed = true;
      return { ...item, output };
    }
    return item;
  });

  return changed ? { ...payload, input: nextInput } : payload;
};
