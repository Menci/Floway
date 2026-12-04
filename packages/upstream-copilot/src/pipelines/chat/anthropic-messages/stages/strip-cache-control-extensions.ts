import { defineCopilotOpFacts } from '../../../dispatch.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

/**
 * Two `cache_control` sub-fields are beta extensions to the base
 * `CacheControlEphemeral` shape that Copilot's stricter Anthropic-Messages-upstream
 * deployments (claude-haiku-4.5, claude-sonnet-4.5/4.6, intermittently
 * claude-opus-4.5) reject:
 *
 *   - `scope`: added by Claude Code's `prompt-caching-scope-2025-11-27` beta.
 *     Copilot returns `cache_control.scope: Extra inputs are not permitted`.
 *   - `ttl`: added by the `extended-cache-ttl-2025-04-11` beta. Floway does
 *     not enable that beta for Copilot, so any `ttl` value trips the same
 *     schema rejection on the body.
 *
 * Walk every position where `cache_control` may appear — system blocks,
 * tools, message content blocks including `tool_use` and `tool_result` —
 * and strip both sub-fields, keeping `{ type: 'ephemeral' }` so prompt
 * caching still primes on slots that do honour the marker.
 *
 * The top-level `cache_control` field is handled by
 * `applyTopLevelCacheControlStage`, which runs first and either ports it
 * onto the last cacheable block (where this stage cleans it) or
 * deletes it when no cacheable block exists.
 *
 * Custom providers that speak Anthropic Messages directly may accept these
 * betas natively; this stage is Copilot-only.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L2909-L2913
 * - https://github.com/caozhiyuan/copilot-api/issues/143
 * - https://github.com/caozhiyuan/copilot-api/issues/144
 * - https://github.com/caozhiyuan/copilot-api/issues/269
 * - https://github.com/caozhiyuan/copilot-api/commit/ce8224c55933f811abe5bf9ba42f9336a7852997
 */
const stripExtensionsFromBlock = <T>(block: T): T => {
  if (typeof block !== 'object' || block === null) return block;
  const record = block as Record<string, unknown>;
  const cacheControl = record.cache_control;
  if (!cacheControl || typeof cacheControl !== 'object') return block;

  const ccRecord = cacheControl as Record<string, unknown>;
  if (!Object.hasOwn(ccRecord, 'scope') && !Object.hasOwn(ccRecord, 'ttl')) return block;

  const { scope: _scope, ttl: _ttl, ...rest } = ccRecord;
  if (Object.keys(rest).length > 0) {
    return { ...record, cache_control: rest } as T;
  }
  const { cache_control: _cc, ...withoutCacheControl } = record;
  return withoutCacheControl as T;
};

const mapIfChanged = <T>(items: T[], transform: (item: T) => T): T[] => {
  let changed = false;
  const next = items.map(item => {
    const updated = transform(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : items;
};

const stripCacheControlExtensions = (body: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  const system = Array.isArray(body.system)
    ? mapIfChanged(body.system, stripExtensionsFromBlock)
    : body.system;
  const tools = body.tools !== undefined
    ? mapIfChanged(body.tools, stripExtensionsFromBlock)
    : body.tools;
  const messages = mapIfChanged(body.messages, message => {
    if (!Array.isArray(message.content)) return message;
    const content = mapIfChanged(message.content as unknown[], stripExtensionsFromBlock);
    return content === (message.content as unknown[])
      ? message
      : ({ ...message, content } as typeof message);
  });

  if (system === body.system && tools === body.tools && messages === body.messages) {
    return body;
  }
  return {
    ...body,
    ...(system !== undefined ? { system } : {}),
    ...(tools !== undefined ? { tools } : {}),
    messages,
  };
};

const space = defineCopilotOpFacts<'anthropicMessages'>();

export const stripCacheControlExtensionsStage = space.defineStage({
  name: 'copilot:anthropic-messages:strip-cache-control-extensions',
  through: {
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
  },
  execute: async (facts, scope) => {
    const body = stripCacheControlExtensions(facts.payload.body);
    return await scope.next(
      body === facts.payload.body
        ? facts
        : { ...facts, payload: { ...facts.payload, body } },
    );
  },
});
