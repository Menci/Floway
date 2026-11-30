import type { CopilotRuntime } from '../../../../runtime.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import { compressDataUrlImages } from '../../common/lib/image-compression.ts';
import { targetSizeForOpenAIResponsesChat } from '../../common/lib/image-size.ts';
import { required } from '@floway-dev/pipeline';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const imageUrls = function* (messages: readonly OpenAIChatCompletionsMessage[]): Generator<string> {
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'image_url') yield part.image_url.url;
    }
  }
};

const compressInlineImages = async (
  payload: OpenAIChatCompletionsPayloadEx,
  modelId: string,
  runtime: CopilotRuntime,
): Promise<OpenAIChatCompletionsPayloadEx> => {
  const compressed = await compressDataUrlImages(
    imageUrls(payload.messages),
    targetSizeForOpenAIResponsesChat(modelId),
    runtime.compressImage,
  );
  if (compressed.size === 0) return payload;
  const messages = mapChanged(payload.messages, message => {
    if (message.role !== 'user' || !Array.isArray(message.content)) return message;
    const content = mapChanged(message.content, part => {
      if (part.type !== 'image_url') return part;
      const url = compressed.get(part.image_url.url);
      return url === undefined ? part : { ...part, image_url: { ...part.image_url, url } };
    });
    return content === message.content ? message : { ...message, content };
  });
  return { ...payload, messages };
};

const space = copilotFactsFor<'openaiChatCompletions'>();

export const createCompressImages = (runtime: CopilotRuntime) => space.defineStage({
  name: 'copilot.openaiChatCompletions.compressImages',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const updated = await compressInlineImages(facts.payload, facts.model.id, runtime);
    return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
  },
});
