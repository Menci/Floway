import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Port Anthropic's top-level `cache_control` onto the last cacheable content
 * block and drop the root field because several Copilot Claude model slots
 * reject top-level `cache_control`.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L2909-L2913
 * - https://github.com/caozhiyuan/copilot-api/issues/269
 */
type TopLevelCacheControl = NonNullable<AnthropicMessagesPayload['cache_control']>;

const CACHEABLE_BLOCK_TYPES = new Set(['text', 'image', 'tool_use', 'tool_result']);

const applyMarkerToBlocks = <Block extends { readonly type: string }>(
  blocks: Block[],
  marker: TopLevelCacheControl,
): { found: boolean; blocks: Block[] } => {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (!CACHEABLE_BLOCK_TYPES.has(block.type)) continue;
    const existing: unknown = Reflect.get(block, 'cache_control');
    if (existing !== undefined && existing !== null) return { found: true, blocks };
    const updated: Block = { ...block };
    Reflect.set(updated, 'cache_control', marker);
    return { found: true, blocks: blocks.with(i, updated) };
  }
  return { found: false, blocks };
};

const shapeApplyTopLevelCacheControl = (current: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  if (!('cache_control' in current) || current.cache_control === undefined) return current;

  const { cache_control: marker, ...rest } = current;
  if (marker === null) return rest;

  for (let messageIndex = rest.messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = rest.messages[messageIndex]!;
    if (typeof message.content === 'string') {
      const block: AnthropicMessagesTextBlockParam = { type: 'text', text: message.content, cache_control: marker };
      return { ...rest, messages: rest.messages.with(messageIndex, { ...message, content: [block] }) };
    }
    if (message.role === 'assistant') {
      const applied = applyMarkerToBlocks(message.content, marker);
      if (!applied.found) continue;
      return applied.blocks === message.content
        ? rest
        : { ...rest, messages: rest.messages.with(messageIndex, { ...message, content: applied.blocks }) };
    }
    const applied = applyMarkerToBlocks(message.content, marker);
    if (!applied.found) continue;
    return applied.blocks === message.content
      ? rest
      : { ...rest, messages: rest.messages.with(messageIndex, { ...message, content: applied.blocks }) };
  }
  return rest;
};

const space = copilotFactsFor<'anthropicMessages'>();

export const applyTopLevelCacheControl = space.defineStage({
  name: 'copilot.anthropicMessages.applyTopLevelCacheControl',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      provides: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const updated = shapeApplyTopLevelCacheControl(facts.payload);
    return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
  },
});
