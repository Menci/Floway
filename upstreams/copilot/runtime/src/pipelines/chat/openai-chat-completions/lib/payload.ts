import {
  memoizedDataUrlCompressor,
  targetSizeForOpenAIResponsesChat,
} from '../../common/lib/image-compression.ts';
import {
  isTextValue,
  isTextValueNonEmpty,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import type { ImageProcessor } from '@floway-dev/platform';
import { isBase64ImageDataUrl } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsImagePart,
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';

type CopilotCacheableMessage = OpenAIChatCompletionsMessageEx<TextValue> & {
  copilot_cache_control?: { type: 'ephemeral' };
};

const isImageUrlPart = (part: unknown): part is OpenAIChatCompletionsImagePart<TextValue> =>
  typeof part === 'object'
  && part !== null
  && (part as { type?: unknown }).type === 'image_url'
  && isTextValue((part as { image_url?: { url?: unknown } }).image_url?.url);

// Recompresses every inline base64 `image_url` part across all message roles to
// WebP copy-on-write. The request-local memoizer goes out of scope when this
// async activation finishes, strictly before the upstream SSE stream starts.
export const compressChatCompletionsInlineImages = async (
  payload: OpenAIChatCompletionsPayloadEx<TextValue>,
  upstreamModelId: string,
  imageProcessor: ImageProcessor,
  fileStore?: LazyTextBlobStore,
): Promise<OpenAIChatCompletionsPayloadEx<TextValue>> => {
  const targets: OpenAIChatCompletionsImagePart<TextValue>[] = [];
  for (const message of payload.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isImageUrlPart(part) && isBase64ImageDataUrl(part.image_url.url)) {
        targets.push(part);
      }
    }
  }

  if (targets.length === 0) return payload;

  const compress = memoizedDataUrlCompressor(targetSizeForOpenAIResponsesChat(upstreamModelId), imageProcessor);
  const compressedUrls = new Map<OpenAIChatCompletionsImagePart<TextValue>, string>();
  const blobCache = new Map<string, Promise<string>>();
  await Promise.all(
    targets.map(async target => {
      const imageUrl = await unspillLazyText(target.image_url.url, fileStore, blobCache);
      compressedUrls.set(target, await compress(imageUrl));
    }),
  );

  const rewritePart = (part: unknown): unknown => {
    if (!isImageUrlPart(part)) return part;
    const url = compressedUrls.get(part);
    if (url === undefined) return part;
    return { ...part, image_url: { ...part.image_url, url } };
  };

  let changed = false;
  const messages = payload.messages.map((message): OpenAIChatCompletionsMessageEx<TextValue> => {
    if (!Array.isArray(message.content)) return message;
    let contentChanged = false;
    const content = message.content.map(part => {
      const next = rewritePart(part);
      if (next !== part) contentChanged = true;
      return next;
    });
    if (!contentChanged) return message;
    changed = true;
    return { ...message, content } as OpenAIChatCompletionsMessageEx<TextValue>;
  });

  return changed ? { ...payload, messages } : payload;
};

// Standard OpenAI Chat Completions assistant messages carry `content` and
// `tool_calls` on the same message:
// https://github.com/openai/openai-node/blob/61539248cbe04665de68a71e6fd878127ae4db87/src/resources/chat/completions/completions.ts#L580-L619
//
// In direct probes against Copilot `/chat/completions` (`gemini-4-neon`),
// Copilot's server-side Gemini converter silently drops `assistant.content`
// whenever `tool_calls` is present on the same message, while non-Gemini
// models preserve it. Splitting into a leading text-only assistant message
// followed by the `tool_calls` message with `content: null` preserves both
// visible text and `reasoning_opaque` continuity (`reasoning_opaque` must stay
// on the `tool_calls` message or Copilot drops both).
type SplittableAssistantMessage = OpenAIChatCompletionsAssistantMessageEx<TextValue> & {
  content: NonNullable<OpenAIChatCompletionsAssistantMessageEx<TextValue>['content']>;
};

const shouldSplitAssistantMessage = (message: OpenAIChatCompletionsMessageEx<TextValue>): message is SplittableAssistantMessage => {
  if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) {
    return false;
  }
  const { content } = message;
  return isTextValue(content) ? isTextValueNonEmpty(content) : Array.isArray(content) && content.length > 0;
};

const splitAssistantMessage = (
  message: SplittableAssistantMessage,
): [OpenAIChatCompletionsAssistantMessageEx<TextValue>, OpenAIChatCompletionsAssistantMessageEx<TextValue>] => [
  {
    role: 'assistant',
    content: message.content,
    ...(message.name === undefined ? {} : { name: message.name }),
  },
  {
    ...message,
    content: null,
  },
];

export const splitGeminiToolCallContent = (
  payload: OpenAIChatCompletionsPayloadEx<TextValue>,
  upstreamModelId: string,
): OpenAIChatCompletionsPayloadEx<TextValue> => {
  if (!upstreamModelId.startsWith('gemini') || !payload.messages.some(shouldSplitAssistantMessage)) {
    return payload;
  }
  return {
    ...payload,
    messages: payload.messages.flatMap((message): OpenAIChatCompletionsMessageEx<TextValue>[] =>
      shouldSplitAssistantMessage(message) ? splitAssistantMessage(message) : [message]),
  };
};

// Prime Copilot's content-addressed prompt cache by tagging the first two
// eligible system messages and the last two eligible non-system messages with
// `copilot_cache_control: { type: 'ephemeral' }` copy-on-write. Must run after
// `splitGeminiToolCallContent` so markers land on the leading text-only
// assistant message rather than the ineligible `content: null` tool-call turn.
//
// References:
// - https://github.com/caozhiyuan/copilot-api/blob/9be0eb602f1ffee7597741c9af9bc66a68e1a241/src/routes/messages/api-flows.ts#L381-L432
const COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT = 2;
const COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT = 2;

const isCacheMarkerEligible = (message: OpenAIChatCompletionsMessageEx<TextValue>): boolean => {
  const { content } = message;
  if (isTextValue(content)) return isTextValueNonEmpty(content);
  return Array.isArray(content) && content.length > 0;
};

const selectCacheMarkerIndexes = (messages: readonly OpenAIChatCompletionsMessageEx<TextValue>[]): Set<number> => {
  const systemIndexes: number[] = [];
  for (let i = 0; i < messages.length && systemIndexes.length < COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT; i++) {
    if (messages[i]!.role === 'system' && isCacheMarkerEligible(messages[i]!)) systemIndexes.push(i);
  }

  const nonSystemIndexes: number[] = [];
  for (let i = messages.length - 1; i >= 0 && nonSystemIndexes.length < COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT; i--) {
    if (messages[i]!.role !== 'system' && isCacheMarkerEligible(messages[i]!)) nonSystemIndexes.push(i);
  }

  return new Set([...systemIndexes, ...nonSystemIndexes]);
};

export const attachCacheControlMarkers = (
  payload: OpenAIChatCompletionsPayloadEx<TextValue>,
): OpenAIChatCompletionsPayloadEx<TextValue> => {
  const indexes = selectCacheMarkerIndexes(payload.messages);
  if (indexes.size === 0) return payload;

  const messages = payload.messages.map((message, index): OpenAIChatCompletionsMessageEx<TextValue> =>
    indexes.has(index)
      ? ({ ...message, copilot_cache_control: { type: 'ephemeral' } } as CopilotCacheableMessage)
      : message);

  return { ...payload, messages };
};
