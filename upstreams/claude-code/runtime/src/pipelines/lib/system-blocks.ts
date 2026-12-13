import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import type { AnthropicMessagesPayload, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';
import { isLazyText, isTextValue, type LazyText, type TextValue } from '@floway-dev/protocols/common';

// Three-block `system` array we send to Anthropic on the re-mimicry path,
// plus the per-request fingerprint helper that feeds the billing block.
//
// `IDENTITY_BLOCK` is the byte-exact identity banner real CC sends as
// `system[1]`; `DEFAULT_TEMPLATE_BLOCK` carries the cache-anchored
// `system[2]` boilerplate and is intentionally a strict subset of the
// v2.1.181 wire shape — see the comment on that constant for why.
//
// `cch=00000` is a literal placeholder, not a client-computed hash.
// Anthropic's CC 2.x native binary emits `x-anthropic-billing-header:
// cc_version=…; cc_entrypoint=cli; cch=00000;` verbatim. sub2api's
// optional xxhash-based signer
// (https://github.com/Wei-Shaw/sub2api/commit/e51c9e50b5376cb486a0b7123e5f1ec026d5c526)
// defaults its `enable_cch_signing` toggle to OFF, and predecessor
// claude-relay-service has never shipped signing at all. Per-request hash
// mutation also poisons Anthropic's prompt cache (claude-code issues
// #40652, #50085, #68900). We ship the placeholder unconditionally.

export const IDENTITY_BLOCK: AnthropicMessagesTextBlockParam = {
  type: 'text',
  text: "You are Claude Code, Anthropic's official CLI for Claude.",
};

// `system[2]` boilerplate carried alongside the identity block on the
// re-mimicry path, with the upstream's per-prefix cache breakpoint sitting
// on this block.
//
// The shape is intentionally a strict subset of the full v2.1.181
// system-prompt body, aligned to sub2api's `claudeCodeSystemPromptExpansion`
// (`backend/internal/service/gateway_service.go` lines 60–70):
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L60-L70
export const DEFAULT_TEMPLATE_BLOCK: AnthropicMessagesTextBlockParam = {
  type: 'text',
  text: `You are an interactive agent that helps users with software engineering tasks. Use the instructions below and the tools available to you to assist the user.

IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.
IMPORTANT: You must NEVER generate or guess URLs for the user unless you are confident that the URLs are for helping the user with programming. You may use URLs provided by the user in their messages or local files.

# Tone and style
 - Only use emojis if the user explicitly requests it. Avoid using emojis in all communication unless asked.
 - Your responses should be short and concise.
 - When referencing specific functions or pieces of code include the pattern file_path:line_number to allow the user to easily navigate to the source code location.
 - When referencing GitHub issues or pull requests, use the owner/repo#123 format (e.g. anthropics/claude-code#100) so they render as clickable links.
 - Do not use a colon before tool calls. Your tool calls may not be shown directly in the output, so text like "Let me read the file:" followed by a read tool call should just be "Let me read the file." with a period.`,
  // The explicit `ttl: '5m'` matches sub2api's `gateway_service.go:4350-4357`.
  cache_control: { type: 'ephemeral', ttl: '5m' },
};

// 12-char ASCII salt, NOT hex-decoded. Ported from sub2api's
// `backend/internal/service/gateway_billing_block.go`:
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_billing_block.go#L13
const FINGERPRINT_SALT_ASCII = '59cf53e54c78';

// Byte indices into the first user-role text; see FINGERPRINT_SALT_ASCII source.
const FINGERPRINT_INDICES = [4, 7, 20] as const;
const MAX_FINGERPRINT_INDEX = Math.max(...FINGERPRINT_INDICES);

const encoder = new TextEncoder();

export const extractFirstUserText = (body: Pick<AnthropicMessagesPayload<TextValue>, 'messages'>): TextValue => {
  for (const msg of body.messages) {
    if (msg.role !== 'user') continue;
    if (isTextValue(msg.content)) return msg.content;
    for (const block of msg.content) {
      if (block.type === 'text') return block.text;
    }
    return '';
  }
  return '';
};

const inlineFingerprintBytes = (text: TextValue): Uint8Array | null => {
  if (typeof text === 'string') return encoder.encode(text);
  const firstChunk = text.chunks[0];
  if (firstChunk?.kind !== 'inline') return null;
  const prefix = encoder.encode(firstChunk.text);
  return prefix.byteLength > MAX_FINGERPRINT_INDEX ? prefix : null;
};

const leadingFingerprintBytes = (
  body: AnthropicMessagesPayload<TextValue>,
  firstUserTextOverride?: string,
): Uint8Array => {
  const inline = inlineFingerprintBytes(extractFirstUserText(body));
  if (inline !== null) return inline;
  if (firstUserTextOverride !== undefined) return encoder.encode(firstUserTextOverride);
  throw new Error('Cannot compute Claude Code version fingerprint from spilled LazyText; unspill before calling');
};

// SHA-256(salt + body-derived 3 bytes + version), first 3 hex chars. The
// 3 body-derived bytes come from UTF-8 indices 4, 7, 20 of the first
// user-message text; positions past the end are filled with 0x30 ('0').
export const computeCcVersionFingerprint = (
  version: string,
  body: AnthropicMessagesPayload<TextValue>,
  firstUserTextOverride?: string,
): string => {
  const utf8 = leadingFingerprintBytes(body, firstUserTextOverride);
  const chars = new Uint8Array(FINGERPRINT_INDICES.length);
  for (let i = 0; i < FINGERPRINT_INDICES.length; i++) {
    const idx = FINGERPRINT_INDICES[i]!;
    chars[i] = idx < utf8.length ? utf8[idx]! : 0x30;
  }
  const salt = encoder.encode(FINGERPRINT_SALT_ASCII);
  const ver = encoder.encode(version);
  const input = new Uint8Array(salt.length + chars.length + ver.length);
  input.set(salt, 0);
  input.set(chars, salt.length);
  input.set(ver, salt.length + chars.length);
  return bytesToHex(sha256(input)).slice(0, 3);
};

export const firstUserFingerprintNeedsUnspill = (text: TextValue): text is LazyText =>
  isLazyText(text) && inlineFingerprintBytes(text) === null;

// Billing-attribution block we drop at `system[0]` on the re-mimicry path.
// Sits BEFORE the cache breakpoint on `system[2]` so the per-request
// fingerprint bytes don't invalidate the cached identity+template prefix.
export const buildBillingBlock = (version: string, fingerprint: string): AnthropicMessagesTextBlockParam => ({
  type: 'text',
  text: `x-anthropic-billing-header: cc_version=${version}.${fingerprint}; cc_entrypoint=cli; cch=00000;`,
});
