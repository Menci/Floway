import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { v4 } from 'uuid';

import {
  buildBillingBlock,
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  extractFirstUserText,
  IDENTITY_BLOCK,
  needsFirstUserFingerprintMaterialization,
} from './system-blocks.ts';
import { CLAUDE_CLI_VERSION } from '../../headers.ts';
import {
  ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS,
  type AnthropicMessagesMessage,
  type AnthropicMessagesPayload,
  type AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import {
  asWireText,
  concatTextValues,
  isLazyText,
  isTextValue,
  isTextValueNonEmpty,
  materializeLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/protocols/common';
import type { UpstreamModel } from '@floway-dev/upstream';

export interface ClaudeCodeMimicryResolvedInputs {
  readonly firstUserSessionText?: string;
  readonly firstUserFingerprintText?: string;
}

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

const firstUserMessageTextParts = (messages: readonly AnthropicMessagesMessage[]): readonly TextValue[] => {
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    if (isTextValue(msg.content)) return [msg.content];
    const parts: TextValue[] = [];
    for (const part of msg.content) {
      if (part.type === 'text' && isTextValueNonEmpty(part.text)) parts.push(part.text);
    }
    return parts;
  }
  return [];
};

const firstUserMessageText = (
  messages: readonly AnthropicMessagesMessage[],
  override?: string,
): string => {
  if (override !== undefined) return override;
  const parts = firstUserMessageTextParts(messages);
  for (const part of parts) {
    if (isLazyText(part)) {
      throw new Error('Cannot derive Claude Code session_id from unmaterialized LazyText without a fileStore');
    }
  }
  return (parts as readonly string[]).join('\n');
};

const hasNonEmptySystemPrompt = (system: string | AnthropicMessagesTextBlockParam[] | undefined): boolean => {
  if (system === undefined) return false;
  if (isTextValue(system)) return isTextValueNonEmpty(system);
  return system.some(block => isTextValue(block.text) && isTextValueNonEmpty(block.text));
};

// Materializes only the first user message's text needed for SHA-256 session_id
// and cc_version fingerprint derivation, leaving every `LazyText` slot in the
// outbound payload intact.
export const resolveClaudeCodeMimicryLazyInputs = async (
  payload: AnthropicMessagesPayload,
  fileStore?: LazyTextBlobStore,
): Promise<ClaudeCodeMimicryResolvedInputs | undefined> => {
  const needsSessionId = !(typeof payload.metadata?.user_id === 'string' && payload.metadata.user_id.length > 0);
  const sessionParts = needsSessionId ? firstUserMessageTextParts(payload.messages) : [];
  const hasLazySession = sessionParts.some(isLazyText);

  // When `payload.system` is non-empty, `hoistUserSystemToMessages` prepends the
  // 22-byte inline `'[System Instructions]\n'` banner as the first user turn,
  // covering all fingerprint indices (`[4, 7, 20]`) without reading blobs.
  const firstText = !hasNonEmptySystemPrompt(payload.system)
    ? extractFirstUserText(payload)
    : '';
  const hasLazyFingerprint = needsFirstUserFingerprintMaterialization(firstText);

  if (!hasLazySession && !hasLazyFingerprint) return undefined;
  if (fileStore === undefined) {
    throw new Error('Cannot apply Claude Code mimicry over LazyText without a fileStore');
  }

  const blobCache = new Map<string, Promise<string>>();
  let firstUserSessionText: string | undefined;
  if (hasLazySession) {
    const resolvedParts = await Promise.all(sessionParts.map(async part =>
      isLazyText(part) ? await materializeLazyText(part, fileStore, blobCache) : part));
    firstUserSessionText = resolvedParts.filter(Boolean).join('\n');
  }

  let firstUserFingerprintText: string | undefined;
  if (hasLazyFingerprint) {
    firstUserFingerprintText = await materializeLazyText(firstText, fileStore, blobCache);
  }

  return {
    ...(firstUserSessionText === undefined ? {} : { firstUserSessionText }),
    ...(firstUserFingerprintText === undefined ? {} : { firstUserFingerprintText }),
  };
};

const sessionIdForPayload = (
  upstreamId: string,
  payload: Pick<AnthropicMessagesPayload, 'messages'>,
  firstUserSessionText?: string,
): string => {
  const firstUser = firstUserMessageText(payload.messages, firstUserSessionText);
  return v4({ random: sha256(textEncoder.encode(`claude-code-session:${upstreamId}${firstUser}`)) });
};

// Runs BEFORE hoistUserSystemToMessages so session_id derives from the caller's
// real first user message rather than the synthetic `[System Instructions]`
// turn; two conversations sharing a system prompt must not share a session id.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/metadata_userid.go#L15
export const synthesizeMetadataUserId = (
  payload: AnthropicMessagesPayload,
  upstreamId: string,
  firstUserSessionText?: string,
): AnthropicMessagesPayload => {
  const existing = payload.metadata?.user_id;
  if (typeof existing === 'string' && existing.length > 0) return payload;

  const deviceId = deviceIdForUpstream(upstreamId);
  const sessionId = sessionIdForPayload(upstreamId, payload, firstUserSessionText);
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
  const system: TextValue | AnthropicMessagesTextBlockParam[] | undefined = payload.system;
  let captured: TextValue = '';
  if (isTextValue(system)) {
    captured = system;
  } else if (system !== undefined) {
    const pieces: TextValue[] = [];
    for (const block of system) {
      if (isTextValue(block.text) && isTextValueNonEmpty(block.text)) {
        if (pieces.length > 0) pieces.push('\n\n');
        pieces.push(block.text);
      }
    }
    captured = concatTextValues(...pieces);
  }
  const nextPayload = { ...payload };
  delete nextPayload.system;

  if (isTextValueNonEmpty(captured)) {
    const hoistedText = asWireText(concatTextValues('[System Instructions]\n', captured));
    const synthetic: AnthropicMessagesMessage[] = [
      { role: 'user', content: [{ type: 'text', text: hoistedText }] },
      { role: 'assistant', content: [{ type: 'text', text: SYNTHETIC_ACK }] },
    ];
    nextPayload.messages = [...synthetic, ...nextPayload.messages];
  }
  return nextPayload;
};

// Drops the per-request `cc_version=${VERSION}.${FP}` billing block at
// `system[0]`, computed on the post-hoist payload Anthropic actually sees.
export const injectBillingBlock = (
  payload: AnthropicMessagesPayload,
  firstUserFingerprintText?: string,
): AnthropicMessagesPayload => {
  const fingerprint = computeCcVersionFingerprint(CLAUDE_CLI_VERSION, payload, firstUserFingerprintText);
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

  inspectMarker(payload.cache_control, true);

  if (payload.tools) {
    for (const tool of payload.tools) {
      inspectMarker(tool.cache_control, false);
    }
  }

  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      inspectMarker(block.cache_control, false);
    }
  }

  for (const message of payload.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if ('cache_control' in block) {
        inspectMarker(block.cache_control, true);
      }
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const inner of block.content) {
          inspectMarker(inner.cache_control, true);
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
  resolvedInputs?: ClaudeCodeMimicryResolvedInputs,
): AnthropicMessagesPayload => {
  const step1 = backfillRequiredFields(payload, model);
  const step2 = synthesizeMetadataUserId(step1, upstreamId, resolvedInputs?.firstUserSessionText);
  const step3 = hoistUserSystemToMessages(step2);
  const step4 = injectBillingBlock(step3, resolvedInputs?.firstUserFingerprintText);
  const step5 = injectIdentityBlock(step4);
  return injectDefaultTemplate(step5);
};
