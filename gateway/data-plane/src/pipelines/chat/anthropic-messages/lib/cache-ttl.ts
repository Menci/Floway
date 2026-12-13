import type { AnthropicMessagesCacheTtl } from '@floway-dev/gateway-contracts';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject, type TextValue } from '@floway-dev/protocols/common';

// https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/beta/beta.ts#L1109
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching#1-hour-cache-duration
const EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11';

const mapIfChanged = <T>(items: readonly T[], transform: (item: T) => T): T[] => {
  let changed = false;
  const next = items.map(item => {
    const updated = transform(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : (items as T[]);
};

const rewriteEphemeralCacheControl = (
  value: unknown,
  targetTtl: '5m' | '1h',
  state: { sawBreakpoint: boolean },
): unknown => {
  if (!isJsonObject(value) || value.type !== 'ephemeral') return value;
  state.sawBreakpoint = true;
  if (targetTtl === '1h') {
    return value.ttl === '1h' ? value : { ...value, ttl: '1h' };
  }
  // Anthropic defaults omitted `ttl` to 5 minutes; stripping the property keeps
  // forced 5m breakpoints compatible with upstreams that reject explicit `ttl`.
  // https://platform.claude.com/docs/en/build-with-claude/prompt-caching
  if (!Object.hasOwn(value, 'ttl')) return value;
  const { ttl: _ttl, ...rest } = value;
  return rest;
};

const rewriteBlockCacheControl = <T>(
  block: T,
  targetTtl: '5m' | '1h',
  state: { sawBreakpoint: boolean },
): T => {
  if (!isJsonObject(block) || !Object.hasOwn(block, 'cache_control')) return block;
  const nextCacheControl = rewriteEphemeralCacheControl(block.cache_control, targetTtl, state);
  return nextCacheControl === block.cache_control
    ? block
    : ({ ...block, cache_control: nextCacheControl } as T);
};

const rewriteMessageBlockCacheControl = <T>(
  block: T,
  targetTtl: '5m' | '1h',
  state: { sawBreakpoint: boolean },
): T => {
  const updated = rewriteBlockCacheControl(block, targetTtl, state);
  if (!isJsonObject(updated) || updated.type !== 'tool_result' || !Array.isArray(updated.content)) {
    return updated;
  }
  const inner = mapIfChanged(
    updated.content,
    item => rewriteBlockCacheControl(item, targetTtl, state),
  );
  return inner === updated.content ? updated : ({ ...updated, content: inner } as T);
};

export const overrideAnthropicMessagesCacheTtl = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayloadEx<TText>,
  anthropicBeta: readonly string[],
  ttl: AnthropicMessagesCacheTtl,
): {
  readonly payload: AnthropicMessagesPayloadEx<TText>;
  readonly anthropicBeta: readonly string[];
} => {
  if (ttl === 'off') return { payload, anthropicBeta };

  const state = { sawBreakpoint: false };
  const hasTopLevel = Object.hasOwn(payload, 'cache_control');
  const nextTopLevel = hasTopLevel
    ? rewriteEphemeralCacheControl(payload.cache_control, ttl, state)
    : undefined;

  const nextTools = payload.tools !== undefined
    ? mapIfChanged(payload.tools, tool => rewriteBlockCacheControl(tool, ttl, state))
    : payload.tools;

  const nextSystem = Array.isArray(payload.system)
    ? mapIfChanged(payload.system, block => rewriteBlockCacheControl(block, ttl, state))
    : payload.system;

  const nextMessages = mapIfChanged(payload.messages, message => {
    if (!Array.isArray(message.content)) return message;
    const content = mapIfChanged(
      message.content as readonly unknown[],
      block => rewriteMessageBlockCacheControl(block, ttl, state),
    );
    return content === (message.content as readonly unknown[])
      ? message
      : ({ ...message, content } as typeof message);
  });

  const topLevelChanged = hasTopLevel && nextTopLevel !== payload.cache_control;
  const nextPayload = !topLevelChanged
    && nextTools === payload.tools
    && nextSystem === payload.system
    && nextMessages === payload.messages
    ? payload
    : ({
        ...payload,
        ...(topLevelChanged ? { cache_control: nextTopLevel } : {}),
        ...(nextTools !== payload.tools ? { tools: nextTools } : {}),
        ...(nextSystem !== payload.system ? { system: nextSystem } : {}),
        ...(nextMessages !== payload.messages ? { messages: nextMessages } : {}),
      } as AnthropicMessagesPayloadEx<TText>);

  const nextBeta = ttl === '1h'
    && state.sawBreakpoint
    && !anthropicBeta.includes(EXTENDED_CACHE_TTL_BETA)
    ? [...anthropicBeta, EXTENDED_CACHE_TTL_BETA]
    : anthropicBeta;

  return { payload: nextPayload, anthropicBeta: nextBeta };
};
