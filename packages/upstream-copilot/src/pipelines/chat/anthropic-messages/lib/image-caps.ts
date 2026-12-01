import { memoizedBase64Compressor } from '../../../common/lib/image-compression.ts';
import type { ImageProcessor, SizeCaps } from '@floway-dev/platform';
import type {
  AnthropicMessagesImageBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesToolResultBlock,
  AnthropicMessagesToolResultContentBlock,
  AnthropicMessagesUserContentBlock,
} from '@floway-dev/protocols/anthropic-messages';

// Per-model image caps for Claude on Copilot's Anthropic Messages endpoint:
// - Opus >= 4.7 samples up to ~3.59 MP within a 2576px long edge.
// - Opus <= 4.6 and sonnet/haiku use the standard ~1.18 MP / 1568px cap.
// References:
// - https://docs.claude.com/en/docs/build-with-claude/vision
// - https://docs.claude.com/en/docs/build-with-claude/vision#evaluate-image-size
const STANDARD_CLAUDE_CAPS: SizeCaps = { maxLongEdge: 1568, maxArea: 1_176_000 };
const HIGH_RES_CLAUDE_CAPS: SizeCaps = { maxLongEdge: 2576, maxArea: 3_588_000 };

export const claudeImageCaps = (upstreamModelId: string): SizeCaps => {
  const opus = /opus-(\d+)(?:[.-](\d+))?/.exec(upstreamModelId);
  if (!opus) return STANDARD_CLAUDE_CAPS;
  const major = Number(opus[1]);
  const minor = opus[2] === undefined ? 0 : Number(opus[2]);
  const highRes = major > 4 || (major === 4 && minor >= 7);
  return highRes ? HIGH_RES_CLAUDE_CAPS : STANDARD_CLAUDE_CAPS;
};

const collectImageBlocks = (messages: readonly AnthropicMessagesMessage[]): AnthropicMessagesImageBlock[] => {
  const blocks: AnthropicMessagesImageBlock[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'image' && block.source.type === 'base64') blocks.push(block);
      else if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner.type === 'image' && inner.source.type === 'base64') blocks.push(inner);
        }
      }
    }
  }
  return blocks;
};

export const compressAnthropicInlineImages = async (
  body: AnthropicMessagesPayload,
  modelId: string,
  processor: ImageProcessor,
): Promise<AnthropicMessagesPayload> => {
  const blocks = collectImageBlocks(body.messages);
  if (blocks.length === 0) return body;

  const caps = claudeImageCaps(modelId);
  const compress = memoizedBase64Compressor(caps, processor);
  const compressedData = new Map<AnthropicMessagesImageBlock, string>();

  await Promise.all(
    blocks.map(async block => {
      if (block.source.type !== 'base64') throw new Error('Image compressor received a non-base64 source');
      compressedData.set(block, await compress(block.source.media_type, block.source.data));
    }),
  );

  const hasCompressedImage = (
    block: AnthropicMessagesToolResultContentBlock | AnthropicMessagesUserContentBlock,
  ): block is AnthropicMessagesImageBlock =>
    block.type === 'image' && compressedData.has(block);

  const hasCompressedToolResultImage = (
    block: AnthropicMessagesUserContentBlock,
  ): block is AnthropicMessagesToolResultBlock & { content: AnthropicMessagesToolResultContentBlock[] } =>
    block.type === 'tool_result'
    && Array.isArray(block.content)
    && block.content.some(hasCompressedImage);

  const rewriteImage = (block: AnthropicMessagesImageBlock): AnthropicMessagesImageBlock => {
    const data = compressedData.get(block);
    if (data === undefined) throw new Error('Missing compressed Anthropic Messages image data');
    if (block.source.type === 'base64' && block.source.media_type === 'image/webp' && block.source.data === data) {
      return block;
    }
    return {
      ...block,
      source: { type: 'base64', media_type: 'image/webp', data },
    };
  };

  const rewriteUserContent = (
    content: AnthropicMessagesUserContentBlock[],
  ): AnthropicMessagesUserContentBlock[] | null => {
    let contentChanged = false;
    const nextContent = content.map(block => {
      if (hasCompressedImage(block)) {
        const updated = rewriteImage(block);
        if (updated !== block) contentChanged = true;
        return updated;
      }
      if (!hasCompressedToolResultImage(block)) return block;
      let innerChanged = false;
      const nextInner = block.content.map(inner => {
        if (!hasCompressedImage(inner)) return inner;
        const updated = rewriteImage(inner);
        if (updated !== inner) innerChanged = true;
        return updated;
      });
      if (!innerChanged) return block;
      contentChanged = true;
      return { ...block, content: nextInner };
    });
    return contentChanged ? nextContent : null;
  };

  let changed = false;
  const messages = body.messages.map(message => {
    if (
      message.role !== 'user'
      || !Array.isArray(message.content)
      || !message.content.some(block => hasCompressedImage(block) || hasCompressedToolResultImage(block))
    ) {
      return message;
    }
    const nextContent = rewriteUserContent(message.content);
    if (nextContent === null) return message;
    changed = true;
    return { ...message, content: nextContent };
  });

  return changed ? { ...body, messages } : body;
};
