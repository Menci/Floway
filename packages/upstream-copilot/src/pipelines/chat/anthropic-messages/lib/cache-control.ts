import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
  AnthropicMessagesUserContentBlock,
} from '@floway-dev/protocols/anthropic-messages';

/**
 * Anthropic's Messages API defines a top-level `cache_control` field that
 * automatically applies a cache_control marker to the last cacheable block
 * in the request. Copilot's `/v1/messages` deployment validates against an
 * older schema for several model slots and rejects the top-level field with
 * `cache_control: Extra inputs are not permitted`.
 *
 * Port the marker onto the last cacheable content block, then drop the
 * top-level field. If the last cacheable block already carries its own
 * `cache_control`, leave it untouched.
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

export const applyTopLevelCacheControl = (body: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  const extended = body as AnthropicMessagesPayload & { readonly cache_control?: { readonly type: 'ephemeral' } };
  const topLevel = extended.cache_control;
  if (topLevel === undefined) return body;

  const { cache_control: _dropped, ...withoutTopLevel } = extended;

  for (let m = withoutTopLevel.messages.length - 1; m >= 0; m--) {
    const message = withoutTopLevel.messages[m];

    if (typeof message.content === 'string') {
      const block: AnthropicMessagesTextBlockParam = { type: 'text', text: message.content, cache_control: topLevel };
      const updatedMessage = { ...message, content: [block] } as AnthropicMessagesMessage;
      return { ...withoutTopLevel, messages: withoutTopLevel.messages.with(m, updatedMessage) };
    }

    for (let b = message.content.length - 1; b >= 0; b--) {
      const block = message.content[b];
      if (!isCacheableBlock(block)) continue;
      if (block.cache_control !== undefined) return withoutTopLevel;
      const updatedBlock = { ...block, cache_control: topLevel };
      const updatedContent = (
        message.content as readonly (AnthropicMessagesUserContentBlock | AnthropicMessagesAssistantInputContentBlock)[]
      ).with(b, updatedBlock);
      const updatedMessage = { ...message, content: updatedContent } as AnthropicMessagesMessage;
      return { ...withoutTopLevel, messages: withoutTopLevel.messages.with(m, updatedMessage) };
    }
  }

  return withoutTopLevel;
};

/**
 * Copilot's stricter Anthropic Messages deployments reject `cache_control.scope`
 * (`prompt-caching-scope-2025-11-27`) and `cache_control.ttl`
 * (`extended-cache-ttl-2025-04-11`) with `Extra inputs are not permitted`.
 * Strip both sub-fields across system blocks, tools, and message content blocks
 * while keeping `{ type: 'ephemeral' }`.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L2909-L2913
 * - https://github.com/caozhiyuan/copilot-api/issues/143
 * - https://github.com/caozhiyuan/copilot-api/issues/144
 * - https://github.com/caozhiyuan/copilot-api/issues/269
 * - https://github.com/caozhiyuan/copilot-api/commit/ce8224c55933f811abe5bf9ba42f9336a7852997
 */
const stripBlockCacheControlExtensions = <T extends object>(block: T): T => {
  const record = block as Record<string, unknown>;
  const cacheControl = record.cache_control;
  if (!cacheControl || typeof cacheControl !== 'object') return block;

  const ccRecord = cacheControl as Record<string, unknown>;
  if (!('scope' in ccRecord) && !('ttl' in ccRecord)) return block;

  const { scope: _scope, ttl: _ttl, ...rest } = ccRecord;
  if (Object.keys(rest).length > 0) {
    return { ...block, cache_control: rest };
  }
  const { cache_control: _removed, ...withoutCacheControl } = record;
  return withoutCacheControl as T;
};

const mapIfChanged = <T>(items: readonly T[], mapItem: (item: T) => T): T[] | null => {
  let changed = false;
  const next = items.map(item => {
    const updated = mapItem(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : null;
};

export const stripCacheControlExtensions = (body: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  const nextSystem = Array.isArray(body.system)
    ? mapIfChanged(body.system, stripBlockCacheControlExtensions)
    : null;
  const nextTools = body.tools
    ? mapIfChanged(body.tools, stripBlockCacheControlExtensions)
    : null;
  const nextMessages = mapIfChanged(body.messages, message => {
    if (!Array.isArray(message.content)) return message;
    const nextContent = mapIfChanged(
      message.content as readonly (AnthropicMessagesUserContentBlock | AnthropicMessagesAssistantInputContentBlock)[],
      stripBlockCacheControlExtensions,
    );
    return nextContent === null ? message : ({ ...message, content: nextContent } as AnthropicMessagesMessage);
  });

  if (nextSystem === null && nextTools === null && nextMessages === null) return body;
  return {
    ...body,
    ...(nextSystem === null ? {} : { system: nextSystem }),
    ...(nextTools === null ? {} : { tools: nextTools }),
    ...(nextMessages === null ? {} : { messages: nextMessages }),
  };
};

/**
 * Copilot's native Anthropic Messages target rejects `eager_input_streaming`
 * on tool definitions with
 * `"tools.N.custom.eager_input_streaming: Extra inputs are not permitted"`.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L1761
 */
export const stripEagerInputStreaming = (body: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  if (!body.tools) return body;
  const nextTools = mapIfChanged(body.tools, tool => {
    if (!('eager_input_streaming' in tool)) return tool;
    const { eager_input_streaming: _dropped, ...rest } = tool as typeof tool & {
      eager_input_streaming?: unknown;
    };
    return rest;
  });
  return nextTools === null ? body : { ...body, tools: nextTools };
};
