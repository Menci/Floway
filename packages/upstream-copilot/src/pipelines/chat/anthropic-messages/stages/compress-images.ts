import { copilotOpSpaces, type CopilotOpRequest } from '../../../dispatch.ts';
import { memoizedBase64Compressor } from '../../common/image-compression.ts';
import { required, type Step } from '@floway-dev/pipeline';
import { type ImageProcessor, type ImageSizeCalculator, type SizeCaps, fitWithin } from '@floway-dev/platform';
import type {
  AnthropicMessagesImageBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesToolResultBlock,
  AnthropicMessagesToolResultContentBlock,
  AnthropicMessagesUserContentBlock,
} from '@floway-dev/protocols/anthropic-messages';
import { UPSTREAM_OP_SLUG, type UpstreamResponse, type UpstreamServices } from '@floway-dev/upstream';

// Per-model image caps for the Claude (Anthropic Messages) egress, measured from the real
// /v1/messages generation path (count_tokens misreports the downscale here).
// Copilot's Anthropic Messages endpoint is Anthropic-only by Copilot's own contract, so
// the caps below are Anthropic's canonical vision limits:
//
// - Opus 4.7 was the first high-resolution Claude model; Opus 4.7 and 4.8
//   sample up to ~3.59 MP within a 2576px long edge.
// - Opus 4.5 / 4.6 and the sonnet / haiku families use the standard ~1.18 MP /
//   1568px cap.
//
// We threshold on the Opus version so future Opus releases inherit the high-res
// tier; every non-Opus Claude model uses the standard cap.
//
// References:
// - Anthropic vision docs: https://docs.claude.com/en/docs/build-with-claude/vision
// - High-res Opus 4.7+ sampling: https://docs.claude.com/en/docs/build-with-claude/vision#evaluate-image-size
const STANDARD_CLAUDE_CAPS: SizeCaps = { maxLongEdge: 1568, maxArea: 1_176_000 };

const claudeImageCaps = (upstreamModelId: string): SizeCaps => {
  const opus = /opus-(\d+)(?:\.(\d+))?/.exec(upstreamModelId);
  if (!opus) return STANDARD_CLAUDE_CAPS;
  const major = Number(opus[1]);
  const minor = opus[2] === undefined ? 0 : Number(opus[2]);
  const highRes = major > 4 || (major === 4 && minor >= 7);
  return highRes ? { maxLongEdge: 2576, maxArea: 3_588_000 } : STANDARD_CLAUDE_CAPS;
};

// Anthropic carries inline images both at the top level of a message's content
// and nested inside tool_result content, mirroring the vision-header scan.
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

const compressInlineImages = async (
  body: AnthropicMessagesPayload,
  modelId: string,
  imageProcessor?: ImageProcessor,
): Promise<AnthropicMessagesPayload> => {
  const blocks = collectImageBlocks(body.messages);
  if (blocks.length === 0) return body;

  const caps = claudeImageCaps(modelId);
  const targetSize: ImageSizeCalculator = source => fitWithin(source, caps);
  const compress = memoizedBase64Compressor(targetSize, imageProcessor);
  const compressedData = new Map<AnthropicMessagesImageBlock, string>();
  await Promise.all(
    blocks.map(async block => {
      if (block.source.type !== 'base64') throw new Error('Image compressor received a non-base64 source');
      compressedData.set(block, await compress(block.source.data));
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
    return {
      ...block,
      source: { type: 'base64', media_type: 'image/webp', data },
    };
  };
  const rewriteUserContent = (content: AnthropicMessagesUserContentBlock[]): AnthropicMessagesUserContentBlock[] =>
    content.map(block => {
      if (hasCompressedImage(block)) return rewriteImage(block);
      if (!hasCompressedToolResultImage(block)) return block;
      return {
        ...block,
        content: block.content.map(inner => (hasCompressedImage(inner) ? rewriteImage(inner) : inner)),
      };
    });

  return {
    ...body,
    messages: body.messages.map(message =>
      message.role === 'user'
      && Array.isArray(message.content)
      && message.content.some(block => hasCompressedImage(block) || hasCompressedToolResultImage(block))
        ? { ...message, content: rewriteUserContent(message.content) }
        : message),
  };
};

type AnthropicMessagesOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

// Recompresses every inline base64 image in the outgoing Anthropic Messages payload to
// WebP before the Copilot upstream call. Shared by both the streaming Anthropic
// Messages pipeline and count_tokens so count_tokens sizes the same recompressed
// payload the chat path sends.
export const createCompressImagesStage = <Op extends AnthropicMessagesOp>(
  op: Op,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];
  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:compress-images`,
    request: {
      needs: { payload: required, model: required },
      provides: { payload: required },
    },
    execute: async (req, scope) => {
      // Finish this nested activation before starting the upstream call. Its
      // request-local memoizer keys are the full source base64 strings, which can
      // be several megabytes each and must not stay live for the response stream.
      const body = await compressInlineImages(req.payload.body, req.model.id, scope.services.imageProcessor);
      return await scope.next(
        body === req.payload.body
          ? req
          : { ...req, payload: { ...req.payload, body } },
      );
    },
  });
};
