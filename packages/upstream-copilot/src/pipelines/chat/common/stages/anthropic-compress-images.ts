import type { CopilotRuntime } from '../../../../runtime.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import { compressBase64Images } from '../lib/image-compression.ts';
import { required } from '@floway-dev/pipeline';
import { fitWithin, type SizeCaps } from '@floway-dev/platform';
import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesImageBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesToolResultContentBlock,
  AnthropicMessagesUserContentBlock,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

// Per-model image caps for the Claude (Anthropic Messages) egress, measured from the real
// /v1/messages generation path (count_tokens misreports the downscale here).
// - Opus 4.7+ samples up to ~3.59 MP within a 2576px long edge.
// - Opus 4.5 / 4.6 and the sonnet / haiku families use the standard ~1.18 MP / 1568px cap.
// References:
// - https://docs.claude.com/en/docs/build-with-claude/vision
// - https://docs.claude.com/en/docs/build-with-claude/vision#evaluate-image-size
const STANDARD_CLAUDE_CAPS: SizeCaps = { maxLongEdge: 1568, maxArea: 1_176_000 };

const claudeImageCaps = (upstreamModelId: string): SizeCaps => {
  const opus = /opus-(\d+)(?:\.(\d+))?/.exec(upstreamModelId);
  if (!opus) return STANDARD_CLAUDE_CAPS;
  const major = Number(opus[1]);
  const minor = opus[2] === undefined ? 0 : Number(opus[2]);
  const highRes = major > 4 || (major === 4 && minor >= 7);
  return highRes ? { maxLongEdge: 2576, maxArea: 3_588_000 } : STANDARD_CLAUDE_CAPS;
};

const inlineImageData = function* (messages: readonly AnthropicMessagesMessage[]): Generator<string> {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'image' && block.source.type === 'base64') yield block.source.data;
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
      for (const inner of block.content) {
        if (inner.type === 'image' && inner.source.type === 'base64') yield inner.source.data;
      }
    }
  }
};

const rewriteImage = (
  image: AnthropicMessagesImageBlock,
  compressed: ReadonlyMap<string, string>,
): AnthropicMessagesImageBlock => {
  if (image.source.type !== 'base64') return image;
  const data = compressed.get(image.source.data);
  if (data === undefined) throw new Error('Missing compressed Copilot Anthropic Messages image');
  return { ...image, source: { type: 'base64', media_type: 'image/webp', data } };
};

const rewriteToolResultPart = (
  part: AnthropicMessagesToolResultContentBlock,
  compressed: ReadonlyMap<string, string>,
): AnthropicMessagesToolResultContentBlock => (part.type === 'image' ? rewriteImage(part, compressed) : part);

const rewriteAssistantBlock = (
  block: AnthropicMessagesAssistantInputContentBlock,
  compressed: ReadonlyMap<string, string>,
): AnthropicMessagesAssistantInputContentBlock => {
  if (block.type === 'image') return rewriteImage(block, compressed);
  if (block.type !== 'tool_result' || !Array.isArray(block.content)) return block;
  const parts = mapChanged(block.content, part => (part.type === 'image' ? rewriteImage(part, compressed) : part));
  return parts === block.content ? block : { ...block, content: parts };
};

const rewriteUserBlock = (
  block: AnthropicMessagesUserContentBlock,
  compressed: ReadonlyMap<string, string>,
): AnthropicMessagesUserContentBlock => {
  if (block.type === 'image') return rewriteImage(block, compressed);
  if (block.type !== 'tool_result' || !Array.isArray(block.content)) return block;
  const parts = mapChanged(block.content, part => rewriteToolResultPart(part, compressed));
  return parts === block.content ? block : { ...block, content: parts };
};

const rewriteMessage = (
  message: AnthropicMessagesMessage,
  compressed: ReadonlyMap<string, string>,
): AnthropicMessagesMessage => {
  if (!Array.isArray(message.content)) return message;
  if (message.role === 'assistant') {
    const content = mapChanged(message.content, block => rewriteAssistantBlock(block, compressed));
    return content === message.content ? message : { ...message, content };
  }
  const content = mapChanged(message.content, block => rewriteUserBlock(block, compressed));
  return content === message.content ? message : { ...message, content };
};

type AnthropicOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

export const createAnthropicCompressImages = <Op extends AnthropicOp>(
  name: string,
  runtime: CopilotRuntime,
) => copilotFactsFor<Op>().defineStage({
  name,
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<Op>>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<UpstreamPayload<Op>>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { payload } = facts;
    const caps = claudeImageCaps(facts.model.id);
    const compressed = await compressBase64Images(
      inlineImageData(payload.messages),
      source => fitWithin(source, caps),
      runtime.compressImage,
    );
    if (compressed.size === 0) return await scope.next(facts);
    const messages = mapChanged(payload.messages, message => rewriteMessage(message, compressed));
    return await scope.next(messages === payload.messages ? facts : { ...facts, payload: { ...payload, messages } });
  },
});
