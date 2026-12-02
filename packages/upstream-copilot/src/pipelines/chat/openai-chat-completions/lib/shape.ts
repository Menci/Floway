import { memoizedDataUrlCompressor } from '../../../common/lib/image-compression.ts';
import { openAIResponsesChatImageCaps } from '../../../common/lib/image-size.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsUserContentPart,
} from '@floway-dev/protocols/openai-chat-completions';
import { isBase64ImageDataUrl } from '@floway-dev/upstream';

export type CopilotCacheableMessage = OpenAIChatCompletionsMessage & {
  copilot_cache_control?: { type: 'ephemeral' };
};

const COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT = 2;
const COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT = 2;
const COPILOT_CONTEXT_CACHE_CONTROL = { type: 'ephemeral' } as const;

const isEligible = (message: OpenAIChatCompletionsMessage): boolean => {
  const { content } = message;
  if (typeof content === 'string') return content.length > 0;
  return Array.isArray(content) && content.length > 0;
};

const selectCacheMarkerIndexes = (messages: readonly OpenAIChatCompletionsMessage[]): Set<number> => {
  const systemIndexes: number[] = [];
  for (let i = 0; i < messages.length && systemIndexes.length < COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT; i++) {
    if (messages[i].role === 'system' && isEligible(messages[i])) systemIndexes.push(i);
  }

  const nonSystemIndexes: number[] = [];
  for (let i = messages.length - 1; i >= 0 && nonSystemIndexes.length < COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT; i--) {
    if (messages[i].role !== 'system' && isEligible(messages[i])) nonSystemIndexes.push(i);
  }

  return new Set([...systemIndexes, ...nonSystemIndexes]);
};

/**
 * Prime Copilot's content-addressed prompt cache by tagging the first two
 * eligible system messages and the last two eligible non-system messages
 * with `copilot_cache_control: { type: 'ephemeral' }`.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/9be0eb602f1ffee7597741c9af9bc66a68e1a241/src/routes/messages/api-flows.ts#L381-L432
 */
export const attachCacheControlMarkers = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  const indexes = selectCacheMarkerIndexes(payload.messages);
  if (indexes.size === 0) return payload;
  return {
    ...payload,
    messages: payload.messages.map((message, index) =>
      indexes.has(index)
        ? ({ ...message, copilot_cache_control: { ...COPILOT_CONTEXT_CACHE_CONTROL } } as CopilotCacheableMessage)
        : message),
  };
};

// https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/services/copilot/create-chat-completions.ts#L28-L49
export const deriveChatInitiator = (messages: readonly OpenAIChatCompletionsMessage[]): 'user' | 'agent' => {
  const lastMessage = messages.at(-1);
  return lastMessage?.role === 'assistant' || lastMessage?.role === 'tool' ? 'agent' : 'user';
};

// https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/services/copilot/create-chat-completions.ts#L28-L49
export const hasChatImage = (messages: readonly OpenAIChatCompletionsMessage[]): boolean =>
  messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));

type OpenAIChatCompletionsImagePart = Extract<OpenAIChatCompletionsUserContentPart, { type: 'image_url' }>;

export const compressChatInlineImages = async (
  payload: OpenAIChatCompletionsPayloadEx,
  modelId: string,
  processor: ImageProcessor,
): Promise<OpenAIChatCompletionsPayloadEx> => {
  const targets: OpenAIChatCompletionsImagePart[] = [];
  for (const message of payload.messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'image_url' && isBase64ImageDataUrl(part.image_url.url)) targets.push(part);
    }
  }

  if (targets.length === 0) return payload;

  const compress = memoizedDataUrlCompressor(openAIResponsesChatImageCaps(modelId), processor);
  const compressedUrls = new Map<OpenAIChatCompletionsImagePart, string>();
  await Promise.all(
    targets.map(async target => {
      compressedUrls.set(target, await compress(target.image_url.url));
    }),
  );

  const hasCompressedImage = (part: OpenAIChatCompletionsUserContentPart): part is OpenAIChatCompletionsImagePart =>
    part.type === 'image_url' && compressedUrls.has(part);
  const rewriteImage = (part: OpenAIChatCompletionsImagePart): OpenAIChatCompletionsImagePart => {
    const url = compressedUrls.get(part);
    if (url === undefined) throw new Error('Missing compressed OpenAI Chat Completions image URL');
    if (part.image_url.url === url) return part;
    return { ...part, image_url: { ...part.image_url, url } };
  };

  let changed = false;
  const messages = payload.messages.map((message): OpenAIChatCompletionsMessage => {
    if (message.role !== 'user' || !Array.isArray(message.content) || !message.content.some(hasCompressedImage)) {
      return message;
    }
    let contentChanged = false;
    const content = message.content.map(part => {
      if (!hasCompressedImage(part)) return part;
      const updated = rewriteImage(part);
      if (updated !== part) contentChanged = true;
      return updated;
    });
    if (!contentChanged) return message;
    changed = true;
    return { ...message, content };
  });

  return changed ? { ...payload, messages } : payload;
};
