import { defineCopilotOpFacts } from '../../../dispatch.ts';
import { required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
  AnthropicMessagesUserContentBlock,
} from '@floway-dev/protocols/anthropic-messages';

/**
 * Anthropic's Anthropic Messages API defines a top-level `cache_control` field that
 * "automatically applies a cache_control marker to the last cacheable block
 * in the request" (per `MessageCreateParamsBase` in the official SDK).
 * Copilot's `/v1/messages` deployment validates against an older schema for
 * several model slots (claude-haiku-4.5, claude-sonnet-4.5, claude-sonnet-4.6,
 * and intermittently claude-opus-4.5) and rejects the top-level field with
 * `cache_control: Extra inputs are not permitted`. Newer slots (opus 4.6/4.7)
 * silently accept it.
 *
 * Port the marker onto the last cacheable content block (mirroring the
 * documented semantics), then drop the top-level field. If the last cacheable
 * block already carries its own `cache_control`, leave it alone — an explicit
 * marker wins over the auto-apply. Sub-field extensions (`scope`, `ttl`)
 * carried in the ported value are cleaned up by
 * `stripCacheControlExtensionsStage`, which runs immediately after.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L2909-L2913
 * - https://github.com/caozhiyuan/copilot-api/issues/269
 */

type CacheableBlock = Extract<
  AnthropicMessagesUserContentBlock | AnthropicMessagesAssistantInputContentBlock,
  { cache_control?: unknown }
>;

const isCacheableBlock = (
  block: AnthropicMessagesUserContentBlock | AnthropicMessagesAssistantInputContentBlock,
): block is CacheableBlock =>
  block.type === 'text' || block.type === 'image' || block.type === 'tool_use' || block.type === 'tool_result';

const applyTopLevelCacheControl = (body: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  const { cache_control: topLevel, ...withoutTopLevel } = body as AnthropicMessagesPayload & {
    cache_control?: { type: 'ephemeral' };
  };
  if (topLevel === undefined) return body;

  for (let m = withoutTopLevel.messages.length - 1; m >= 0; m--) {
    const message = withoutTopLevel.messages[m];

    if (typeof message.content === 'string') {
      const block: AnthropicMessagesTextBlockParam = { type: 'text', text: message.content, cache_control: topLevel };
      const updatedMessage = {
        ...message,
        content: [block],
      } as AnthropicMessagesMessage;
      const messages = withoutTopLevel.messages.map((item, idx) => (idx === m ? updatedMessage : item));
      return { ...withoutTopLevel, messages };
    }

    for (let b = message.content.length - 1; b >= 0; b--) {
      const block = message.content[b];
      if (!isCacheableBlock(block)) continue;
      if (block.cache_control !== undefined) {
        return withoutTopLevel;
      }
      const updatedBlock = { ...block, cache_control: topLevel };
      const content = message.content.map((item, idx) => (idx === b ? updatedBlock : item));
      const updatedMessage = { ...message, content } as AnthropicMessagesMessage;
      const messages = withoutTopLevel.messages.map((item, idx) => (idx === m ? updatedMessage : item));
      return { ...withoutTopLevel, messages };
    }
  }

  return withoutTopLevel;
};

const space = defineCopilotOpFacts<'anthropicMessages'>();

export const applyTopLevelCacheControlStage = space.defineStage({
  name: 'copilot:anthropic-messages:apply-top-level-cache-control',
  through: {
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
  },
  execute: async (facts, scope) => {
    const body = applyTopLevelCacheControl(facts.payload.body);
    return await scope.next(
      body === facts.payload.body
        ? facts
        : { ...facts, payload: { ...facts.payload, body } },
    );
  },
});
