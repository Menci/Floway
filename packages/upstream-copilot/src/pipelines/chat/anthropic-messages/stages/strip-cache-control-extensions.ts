import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import { required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Strip `scope` and `ttl` beta extensions from `cache_control` markers on
 * system blocks, tools, and message content blocks while preserving any
 * remaining fields on the marker object.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L2909-L2913
 * - https://github.com/caozhiyuan/copilot-api/issues/143
 * - https://github.com/caozhiyuan/copilot-api/issues/144
 * - https://github.com/caozhiyuan/copilot-api/issues/269
 * - https://github.com/caozhiyuan/copilot-api/commit/ce8224c55933f811abe5bf9ba42f9336a7852997
 */
const stripCacheControlExtensionsFromEntry = <Entry extends object>(entry: Entry): Entry => {
  if (!Object.hasOwn(entry, 'cache_control')) return entry;
  const cache: unknown = Reflect.get(entry, 'cache_control');
  if (!isJsonObject(cache) || (!Object.hasOwn(cache, 'scope') && !Object.hasOwn(cache, 'ttl'))) {
    return entry;
  }
  const { scope: _scope, ttl: _ttl, ...marker } = cache;
  const updated: Entry = { ...entry };
  if (Object.keys(marker).length > 0) Reflect.set(updated, 'cache_control', marker);
  else Reflect.deleteProperty(updated, 'cache_control');
  return updated;
};

const stripFromMessage = (message: AnthropicMessagesMessage): AnthropicMessagesMessage => {
  if (!Array.isArray(message.content)) return message;
  if (message.role === 'assistant') {
    const content = mapChanged(message.content, stripCacheControlExtensionsFromEntry);
    return content === message.content ? message : { ...message, content };
  }
  const content = mapChanged(message.content, stripCacheControlExtensionsFromEntry);
  return content === message.content ? message : { ...message, content };
};

const shapeStripCacheControlExtensions = (payload: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  const system = Array.isArray(payload.system) ? mapChanged(payload.system, stripCacheControlExtensionsFromEntry) : payload.system;
  const tools = payload.tools === undefined ? undefined : mapChanged(payload.tools, stripCacheControlExtensionsFromEntry);
  const messages = mapChanged(payload.messages, stripFromMessage);
  return system === payload.system && tools === payload.tools && messages === payload.messages
    ? payload
    : {
        ...payload,
        ...(system === undefined ? {} : { system }),
        ...(tools === undefined ? {} : { tools }),
        messages,
      };
};

const space = copilotFactsFor<'anthropicMessages'>();

export const stripCacheControlExtensions = space.defineStage({
  name: 'copilot.anthropicMessages.stripCacheControlExtensions',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      provides: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const updated = shapeStripCacheControlExtensions(facts.payload);
    return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
  },
});
