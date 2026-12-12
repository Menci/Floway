import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { v4 } from 'uuid';

import {
  buildBillingBlock,
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  IDENTITY_BLOCK,
} from './system-blocks.ts';
import { CLAUDE_CLI_VERSION } from '../../headers.ts';
import {
  ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS,
  type AnthropicMessagesMessage,
  type AnthropicMessagesPayload,
  type AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModel } from '@floway-dev/upstream';

// Synthetic assistant turn closing the hoisted user/assistant pair so
// Anthropic's role-alternation guard stays satisfied. Matches sub2api:
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L4480-L4486
const SYNTHETIC_ACK = 'Understood. I will follow these instructions.';

// Anthropic's prompt-caching API enforces a maximum of 4 cache_control markers
// across system blocks, tools, and message content blocks:
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const ANTHROPIC_CACHE_BREAKPOINT_CAP = 4;

const textEncoder = new TextEncoder();

// Real Claude Code always sends `max_tokens` and `temperature` on every
// request body. Sub2api backfills both unconditionally
// (`backend/internal/service/gateway_service.go:1301-1314`); we cap
// `max_tokens` to the model's advertised output limit when present and fall
// back to ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS.
export const backfillRequiredFields = (
  payload: AnthropicMessagesPayload,
  model: UpstreamModel,
): AnthropicMessagesPayload => {
  const next = { ...payload };
  next.max_tokens ??= model.limits.max_output_tokens ?? ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS;
  next.temperature ??= 1;
  return next;
};

// 64-hex (32-byte) device_id, matching the format real CC emits:
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_prompt_test.go#L17
const deviceIdForUpstream = (upstreamId: string): string =>
  bytesToHex(sha256(textEncoder.encode(`claude-code-device:${upstreamId}`)));

const firstUserMessageText = (messages: readonly AnthropicMessagesMessage[]): string => {
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    if (typeof msg.content === 'string') return msg.content;
    return msg.content
      .map(part => (part.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
};

const sessionIdForPayload = (upstreamId: string, payload: Pick<AnthropicMessagesPayload, 'messages'>): string => {
  const firstUser = firstUserMessageText(payload.messages);
  return v4({ random: sha256(textEncoder.encode(`claude-code-session:${upstreamId}${firstUser}`)) });
};

// Runs BEFORE hoistUserSystemToMessages so session_id derives from the caller's
// real first user message rather than the synthetic `[System Instructions]`
// turn; two conversations sharing a system prompt must not share a session id.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/metadata_userid.go#L15
export const synthesizeMetadataUserId = (
  payload: AnthropicMessagesPayload,
  upstreamId: string,
): AnthropicMessagesPayload => {
  const existing = payload.metadata?.user_id;
  if (typeof existing === 'string' && existing.length > 0) return payload;

  const deviceId = deviceIdForUpstream(upstreamId);
  const sessionId = sessionIdForPayload(upstreamId, payload);
  const userId = JSON.stringify({ device_id: deviceId, account_uuid: '', session_id: sessionId });
  return {
    ...payload,
    metadata: { ...payload.metadata, user_id: userId },
  };
};

// Moves caller-supplied `system` content into a synthetic leading
// user/assistant turn so `payload.system` is reserved for the three mimicry
// blocks.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L4480-L4486
export const hoistUserSystemToMessages = (
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload => {
  const system: string | AnthropicMessagesTextBlockParam[] | undefined = payload.system;
  let captured = '';
  if (typeof system === 'string') {
    captured = system;
  } else if (system !== undefined) {
    captured = system
      .map(block => block.text)
      .filter(text => typeof text === 'string' && text.length > 0)
      .join('\n\n');
  }
  const nextPayload = { ...payload };
  delete nextPayload.system;

  if (captured !== '') {
    const synthetic: AnthropicMessagesMessage[] = [
      { role: 'user', content: [{ type: 'text', text: `[System Instructions]\n${captured}` }] },
      { role: 'assistant', content: [{ type: 'text', text: SYNTHETIC_ACK }] },
    ];
    nextPayload.messages = [...synthetic, ...nextPayload.messages];
  }
  return nextPayload;
};

// Drops the per-request `cc_version=${VERSION}.${FP}` billing block at
// `system[0]`, computed on the post-hoist payload Anthropic actually sees.
export const injectBillingBlock = (payload: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  const fingerprint = computeCcVersionFingerprint(CLAUDE_CLI_VERSION, payload);
  const block = buildBillingBlock(CLAUDE_CLI_VERSION, fingerprint);
  return { ...payload, system: [block] };
};

// Appends the canonical Claude Code identity block at `system[1]`.
export const injectIdentityBlock = (payload: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  if (!Array.isArray(payload.system)) {
    throw new Error('inject-identity-block: expected system to be an array (inject-billing-block must run first)');
  }
  return { ...payload, system: [...payload.system, IDENTITY_BLOCK] };
};

const inspectCacheBreakpoints = (
  payload: AnthropicMessagesPayload,
): { readonly count: number; readonly has1hAfterSystem: boolean } => {
  let count = 0;
  let has1hAfterSystem = false;

  const inspectMarker = (marker: unknown, afterSystem: boolean): void => {
    if (typeof marker !== 'object' || marker === null) return;
    count++;
    if (afterSystem && (marker as { ttl?: unknown }).ttl === '1h') {
      has1hAfterSystem = true;
    }
  };

  if ('cache_control' in payload && payload.cache_control) {
    inspectMarker(payload.cache_control, true);
  }

  if (payload.tools) {
    for (const tool of payload.tools) {
      if ('cache_control' in tool && tool.cache_control) {
        inspectMarker(tool.cache_control, false);
      }
    }
  }

  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (block.cache_control) inspectMarker(block.cache_control, false);
    }
  }

  for (const message of payload.messages) {
    if (typeof message.content === 'string') continue;
    for (const block of message.content) {
      if ('cache_control' in block && block.cache_control) {
        inspectMarker(block.cache_control, true);
      }
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const inner of block.content) {
          if ('cache_control' in inner && inner.cache_control) {
            inspectMarker(inner.cache_control, true);
          }
        }
      }
    }
  }

  return { count, has1hAfterSystem };
};

// Appends the cached default-template block at `system[2]`, demoting its
// `cache_control` marker when the caller already sits at or above Anthropic's
// four-breakpoint cap, and upgrading its TTL to `1h` when any downstream
// breakpoint uses `1h` so Anthropic's longer-before-shorter TTL ordering holds.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching#mixing-different-ttls
export const injectDefaultTemplate = (payload: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  if (!Array.isArray(payload.system)) {
    throw new Error('inject-default-template: expected system to be an array (inject-billing-block must run first)');
  }
  const { count, has1hAfterSystem } = inspectCacheBreakpoints(payload);
  const templateBlock = count >= ANTHROPIC_CACHE_BREAKPOINT_CAP
    ? { type: 'text' as const, text: DEFAULT_TEMPLATE_BLOCK.text }
    : has1hAfterSystem
      ? { ...DEFAULT_TEMPLATE_BLOCK, cache_control: { type: 'ephemeral' as const, ttl: '1h' as const } }
      : DEFAULT_TEMPLATE_BLOCK;
  return { ...payload, system: [...payload.system, templateBlock] };
};

// Complete re-mimicry pipeline for non-CC-shaped inbound traffic. Order is
// load-bearing: backfill -> synthesize user_id -> hoist system -> billing
// block -> identity block -> default template.
export const applyClaudeCodeMimicry = (
  payload: AnthropicMessagesPayload,
  model: UpstreamModel,
  upstreamId: string,
): AnthropicMessagesPayload => {
  const step1 = backfillRequiredFields(payload, model);
  const step2 = synthesizeMetadataUserId(step1, upstreamId);
  const step3 = hoistUserSystemToMessages(step2);
  const step4 = injectBillingBlock(step3);
  const step5 = injectIdentityBlock(step4);
  return injectDefaultTemplate(step5);
};
