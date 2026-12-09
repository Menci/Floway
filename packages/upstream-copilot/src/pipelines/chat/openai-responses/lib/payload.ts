import { restoreInputItemIds } from './item-id-membrane.ts';
import { memoizedDataUrlCompressor } from '../../common/lib/image-compression.ts';
import { targetSizeForOpenAIResponsesChat } from '../../common/lib/image-size.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import { isBase64ImageDataUrl } from '@floway-dev/protocols/common';
import {
  collectOpenAIResponsesTools,
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesAssistantInputContent,
  type OpenAIResponsesInputContent,
  type OpenAIResponsesInputImage,
  type OpenAIResponsesOutputRefusal,
  type OpenAIResponsesTool,
  type OpenAIResponsesToolChoice,
  type OpenAIResponsesToolOutputContent,
} from '@floway-dev/protocols/openai-responses';

// A single client request can reach this boundary more than once (e.g. a
// fallback attempt or server-tool continuation) carrying the same nested image
// part. Stamp the generated URL non-enumerably on our freshly cloned copy so
// re-entry skips lossy WebP re-encoding without mutating caller inputs.
const compressedImageUrl = Symbol('compressedImageUrl');
type CompressibleImagePart = OpenAIResponsesInputImage & { image_url: string; [compressedImageUrl]?: string };

export const compressResponsesInlineImages = async (
  input: CanonicalOpenAIResponsesInputItem[],
  upstreamModelId: string,
  imageProcessor?: ImageProcessor,
): Promise<CanonicalOpenAIResponsesInputItem[]> => {
  const targets: Array<{ part: CompressibleImagePart; imageUrl: string }> = [];
  for (const item of input) {
    const parts = item.type === 'message'
      ? item.content
      : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (part.type !== 'input_image' || typeof part.image_url !== 'string') continue;
      const imagePart = part as CompressibleImagePart;
      if (imagePart[compressedImageUrl] === imagePart.image_url || !isBase64ImageDataUrl(imagePart.image_url)) continue;
      targets.push({ part: imagePart, imageUrl: imagePart.image_url });
    }
  }

  if (targets.length === 0) return input;

  const compress = memoizedDataUrlCompressor(targetSizeForOpenAIResponsesChat(upstreamModelId), imageProcessor);
  const compressedUrls = new Map<CompressibleImagePart, string>();
  await Promise.all(
    targets.map(async target => {
      compressedUrls.set(target.part, await compress(target.imageUrl));
    }),
  );

  const hasCompressedImage = (
    part: OpenAIResponsesInputContent | OpenAIResponsesOutputRefusal | OpenAIResponsesAssistantInputContent,
  ): part is CompressibleImagePart =>
    part.type === 'input_image' && compressedUrls.has(part as CompressibleImagePart);

  const rewriteImage = (part: CompressibleImagePart): CompressibleImagePart => {
    const imageUrl = compressedUrls.get(part);
    if (imageUrl === undefined) throw new Error('Missing compressed OpenAI Responses image URL');
    const rewritten: CompressibleImagePart = { ...part, image_url: imageUrl };
    Object.defineProperty(rewritten, compressedImageUrl, {
      configurable: true,
      value: imageUrl,
      writable: true,
    });
    return rewritten;
  };

  const rewriteParts = <TPart extends OpenAIResponsesInputContent | OpenAIResponsesOutputRefusal | OpenAIResponsesToolOutputContent>(
    parts: TPart[],
  ): TPart[] =>
    parts.map(part => (hasCompressedImage(part) ? rewriteImage(part) as TPart : part));

  return input.map(item => {
    if (item.type === 'message' && Array.isArray(item.content)) {
      return item.content.some(hasCompressedImage)
        ? { ...item, content: rewriteParts(item.content) } as CanonicalOpenAIResponsesInputItem
        : item;
    }
    if ((item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output)) {
      return item.output.some(hasCompressedImage)
        ? { ...item, output: rewriteParts(item.output) }
        : item;
    }
    return item;
  });
};

// Some Copilot data planes reject empty namespace descriptions permitted by
// OpenAI's schema.
// References:
// - https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
// - https://github.com/caozhiyuan/copilot-api/issues/345
// - https://github.com/engineersamuel/copilot-proxy-rs/commit/1c23d7237bd1bd7c24045d0d426412851bfd57f6
const fillEmptyNamespaceDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool =>
  tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

export const fillEmptyNamespaceDescriptions = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload =>
  mapOpenAIResponsesTools(payload, fillEmptyNamespaceDescription);

// Copilot rejects any `service_tier` value on `/responses` with HTTP 400
// `unsupported_value`, even on `-fast` variants.
// https://github.com/caozhiyuan/copilot-api/commit/f7835a44f06976cab874700e4d94a5f5c0379369
export const stripServiceTier = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload => {
  if (!('service_tier' in payload)) return payload;
  const { service_tier: _stripped, ...rest } = payload;
  return rest;
};

// Copilot rejects public `image_generation` tools on `/responses`.
// https://developers.openai.com/api/docs/guides/tools-image-generation
// https://github.com/caozhiyuan/copilot-api/blob/5d37d5b1ac6566c935a5c26d046396ee5fa423cc/src/routes/responses/handler.ts#L187-L204
const isImageGenerationTool = (tool: OpenAIResponsesTool): boolean => tool.type === 'image_generation';

const isImageGenerationToolChoice = (choice: OpenAIResponsesToolChoice | null | undefined): boolean =>
  typeof choice === 'object' && choice !== null && choice.type === 'image_generation';

export const stripImageGenerationFromPayload = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload => {
  let removedTool = false;
  let toolsChanged = false;
  let nextTools = payload.tools;

  if (Array.isArray(payload.tools)) {
    const filtered = payload.tools.filter(tool => {
      const drop = isImageGenerationTool(tool);
      removedTool ||= drop;
      return !drop;
    });
    if (filtered.length !== payload.tools.length) {
      toolsChanged = true;
      nextTools = filtered.length === 0 ? undefined : filtered;
    }
  }

  let inputChanged = false;
  const nextInput = payload.input.map(item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const filtered = item.tools.filter(tool => {
      const drop = isImageGenerationTool(tool);
      removedTool ||= drop;
      return !drop;
    });
    if (filtered.length === item.tools.length) return item;
    inputChanged = true;
    return { ...item, tools: filtered };
  });

  let next: CanonicalOpenAIResponsesPayload;
  if (toolsChanged || inputChanged) {
    const { tools: _oldTools, ...rest } = payload;
    next = {
      ...rest,
      ...(nextTools !== undefined ? { tools: nextTools } : {}),
      input: inputChanged ? nextInput : payload.input,
    };
  } else {
    next = payload;
  }

  if (isImageGenerationToolChoice(next.tool_choice)) {
    if (collectOpenAIResponsesTools(next).length === 0) {
      const { tool_choice: _oldChoice, ...rest } = next;
      return rest;
    }
    return { ...next, tool_choice: 'none' };
  }

  if (typeof next.tool_choice === 'object' && next.tool_choice !== null && next.tool_choice.type === 'allowed_tools') {
    const allowed = next.tool_choice.tools.filter(tool => tool.type !== 'image_generation');
    if (allowed.length === next.tool_choice.tools.length) return next;
    if (allowed.length === 0 && next.tool_choice.mode === 'auto') {
      return { ...next, tool_choice: 'none' };
    }
    return { ...next, tool_choice: { ...next.tool_choice, tools: allowed } };
  }

  if (removedTool && next.tool_choice === 'required' && collectOpenAIResponsesTools(next).length === 0) {
    const { tool_choice: _oldChoice, ...rest } = next;
    return rest;
  }

  return next;
};

const itemHasImage = (item: CanonicalOpenAIResponsesInputItem): boolean => {
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
  return Array.isArray(content) && content.some(part => part.type === 'input_image');
};

// References:
// - https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L75-L87
// - https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L176-L201
export const deriveResponsesHeaders = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
): HttpHeaders => {
  const lastItem = input.at(-1);
  const role = lastItem === undefined ? undefined : (lastItem as { role?: unknown }).role;
  const initiator: 'user' | 'agent' = lastItem !== undefined
    && (role === undefined || role === null || role === '' || role === 'assistant')
    ? 'agent'
    : 'user';

  let headers: HttpHeaders = [['x-initiator', initiator]];
  if (input.some(itemHasImage)) {
    headers = setHeader(headers, 'copilot-vision-request', 'true');
  }
  return headers;
};

export const prepareResponsesPayload = async (
  payload: CanonicalOpenAIResponsesPayload,
  upstreamModelId: string,
  imageProcessor?: ImageProcessor,
): Promise<CanonicalOpenAIResponsesPayload> => {
  const compressedInput = await compressResponsesInlineImages(
    payload.input,
    upstreamModelId,
    imageProcessor,
  );
  const withImages = compressedInput === payload.input
    ? payload
    : { ...payload, input: compressedInput };

  return restoreInputItemIds(
    stripImageGenerationFromPayload(
      stripServiceTier(
        fillEmptyNamespaceDescriptions(withImages),
      ),
    ),
  );
};
