import { defineCopilotOpFacts } from '../../../dispatch.ts';
import { memoizedDataUrlCompressor } from '../../common/image-compression.ts';
import { targetSizeForOpenAIResponsesChat } from '../../common/image-size.ts';
import { required } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsUserContentPart,
} from '@floway-dev/protocols/openai-chat-completions';
import { isBase64ImageDataUrl } from '@floway-dev/upstream';

type OpenAIChatCompletionsImagePart = Extract<OpenAIChatCompletionsUserContentPart, { type: 'image_url' }>;

const compressInlineImages = async (
  payload: OpenAIChatCompletionsPayloadEx,
  modelId: string,
  imageProcessor?: ImageProcessor,
): Promise<OpenAIChatCompletionsPayloadEx> => {
  const targets: OpenAIChatCompletionsImagePart[] = [];
  for (const message of payload.messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'image_url' && isBase64ImageDataUrl(part.image_url.url)) targets.push(part);
    }
  }

  if (targets.length === 0) return payload;

  const compress = memoizedDataUrlCompressor(targetSizeForOpenAIResponsesChat(modelId), imageProcessor);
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
    return { ...part, image_url: { ...part.image_url, url } };
  };
  return {
    ...payload,
    messages: payload.messages.map((message): OpenAIChatCompletionsMessage => {
      if (message.role !== 'user' || !Array.isArray(message.content) || !message.content.some(hasCompressedImage)) return message;
      return {
        ...message,
        content: message.content.map(part => (hasCompressedImage(part) ? rewriteImage(part) : part)),
      };
    }),
  };
};

const space = defineCopilotOpFacts<'openaiChatCompletions'>();

// Recompresses every inline base64 image (`data:image/*;base64,...` in an
// `image_url` part) in the outgoing OpenAI Chat Completions payload to WebP before
// the Copilot upstream call. Remote https image references are left untouched.
export const compressImagesStage = space.defineStage({
  name: 'copilot:openai-chat-completions:compress-images',
  through: {
    request: {
      needs: { payload: required, model: required },
      provides: { payload: required },
    },
  },
  execute: async (facts, scope) => {
    // Finish this nested activation before starting the upstream call. Its
    // request-local memoizer keys are the full source data URLs, which can be
    // several megabytes each and must not stay live for the response stream.
    const payload = await compressInlineImages(facts.payload, facts.model.id, scope.services.imageProcessor);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});
