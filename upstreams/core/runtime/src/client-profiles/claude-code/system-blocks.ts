import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { isLazyText, isTextValue, type LazyText, type TextValue } from '@floway-dev/json-shared';
import type { AnthropicMessagesPayload, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';

// Three-block `system` array we send on the re-mimicry path, plus the
// per-request fingerprint helper that feeds the billing block.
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
  // Matches live `claude-cli/2.1.333` wire captures: `system[1]` carries an
  // ephemeral cache breakpoint without an explicit `ttl` field.
  // https://harness.dtmont.com/claude-code/system-prompt/
  cache_control: { type: 'ephemeral' },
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
  // Matches live `claude-cli/2.1.333` wire captures: ephemeral breakpoint
  // without an explicit `ttl` field (defaults to 5m on Anthropic and avoids
  // requiring `extended-cache-ttl` support on relays).
  // https://harness.dtmont.com/claude-code/system-prompt/
  cache_control: { type: 'ephemeral' },
};

// Lean-layout `system[2]` boilerplate for Claude models carrying Claude Code's
// `lean_prompt` capability (Claude 5.x Opus/Fable/Mythos/Haiku, Claude 5.x+
// Sonnet minor releases, and `-eap` models). Uses the same tool-agnostic
// subset philosophy as `DEFAULT_TEMPLATE_BLOCK`: keeps the verbatim Lean
// opener, security policy, and terminal/navigation `# Harness` bullets from
// Claude Code v2.1.333 while omitting permission-mode, hook, and dedicated-tool
// directives that would steer non-CC downstream clients.
// https://harness.dtmont.com/claude-code/system-prompt/
// https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.333.tgz
export const LEAN_TEMPLATE_BLOCK: AnthropicMessagesTextBlockParam = {
  type: 'text',
  text: `You are an agent working with the user toward their goals, using your own judgment along the way.

IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.

# Harness
 - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.
 - Reference code as \`file_path:line_number\` — it's clickable.`,
  cache_control: { type: 'ephemeral' },
};

// Matches Claude model IDs that select Claude Code's Lean prompt layout in
// `@anthropic-ai/claude-code-linux-x64@2.1.333` (`lean_prompt` capability):
// Claude 5.x Opus/Fable/Mythos/Haiku, Claude 5.x+ Sonnet minor releases
// (excluding classic `claude-sonnet-5`), Claude 6+, and `-eap` models.
// Unknown or non-Claude IDs default to Classic.
// https://harness.dtmont.com/claude-code/system-prompt/
// https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.333.tgz
const LEAN_PROMPT_MODEL_RE = /(?:^|[./:@-])claude-(?:(?:opus|fable|mythos|haiku)-5|sonnet-5-[1-9](?=$|[.\-_:@[])|[a-z]+-(?:[6-9]|[1-9]\d))(?:$|[.\-_:@[])|(?:^|[./:@-])claude-[a-z0-9-]+-eap(?:$|[.\-_:@[])/i;

export const isLeanPromptModel = (modelId: string): boolean => LEAN_PROMPT_MODEL_RE.test(modelId);

export const pickDefaultTemplateBlock = (modelId: string): AnthropicMessagesTextBlockParam =>
  isLeanPromptModel(modelId) ? LEAN_TEMPLATE_BLOCK : DEFAULT_TEMPLATE_BLOCK;

// 12-char ASCII salt, NOT hex-decoded. Ported from sub2api's
// `backend/internal/service/gateway_billing_block.go`:
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_billing_block.go#L13
const FINGERPRINT_SALT_ASCII = '59cf53e54c78';

// Byte indices into the first user-role text; see FINGERPRINT_SALT_ASCII source.
const FINGERPRINT_INDICES = [4, 7, 20] as const;
const MAX_FINGERPRINT_INDEX = Math.max(...FINGERPRINT_INDICES);
// Every UTF-16 code unit encodes to at least 1 UTF-8 byte, so reading
// `MAX_FINGERPRINT_INDEX + 1` code units via `readLazyTextPrefix` (which keeps
// surrogate pairs intact) yields identical UTF-8 bytes at all fingerprint indices.
export const FINGERPRINT_PREFIX_CHARS = MAX_FINGERPRINT_INDEX + 1;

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
  throw new Error('Cannot compute Claude Code version fingerprint from spilled LazyText; pass a resolved prefix before calling');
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

// Anthropic's prompt-caching API rejects requests that carry more than four
// `cache_control` markers; the docs state "the API enforces a maximum of 4
// cache points per request" and the budget is shared across system blocks,
// tools, and message content blocks. Reference:
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
// sub2api's `gateway_service.go:71` ports the same constant
// (`maxCacheControlBlocks = 4`) and enforces it in `enforceCacheControlLimit`
// at line 4581.
export const ANTHROPIC_CACHE_BREAKPOINT_CAP = 4;

const hasCacheControl = (item: object): boolean =>
  'cache_control' in item && Boolean((item as { cache_control?: unknown }).cache_control);

const stripCacheControl = <T extends object>(item: T): T => {
  if (!('cache_control' in item)) return item;
  const { cache_control: _dropped, ...rest } = item as T & { cache_control?: unknown };
  return rest as T;
};

const mapRight = <T>(items: readonly T[], fn: (item: T, index: number) => T): T[] =>
  items.toReversed().map((item, i) => fn(item, items.length - 1 - i)).toReversed();

// Enforces Anthropic's 4-breakpoint cap while keeping injected Claude Code
// `system` breakpoints (`protectedSystemIndices`) intact.
//
// Reserve-then-walk-backward: reserve budget for protected system blocks first,
// then walk caller breakpoints backward in reverse Anthropic prefix order
// (`messages` -> non-protected `system` -> `tools`), keeping each breakpoint
// until the remaining budget reaches 0 and stripping any earlier ones.
export const trimCallerCacheBreakpoints = (
  payload: AnthropicMessagesPayload<TextValue>,
  protectedSystemIndices: ReadonlySet<number>,
): AnthropicMessagesPayload<TextValue> => {
  const protectedCount = Array.isArray(payload.system)
    ? payload.system.filter((block, i) => protectedSystemIndices.has(i) && Boolean(block.cache_control)).length
    : 0;

  let remaining = Math.max(0, ANTHROPIC_CACHE_BREAKPOINT_CAP - protectedCount);
  const keepOrStrip = <T extends object>(item: T): T => {
    if (!hasCacheControl(item)) return item;
    if (remaining > 0) {
      remaining--;
      return item;
    }
    return stripCacheControl(item);
  };

  const messages = mapRight(payload.messages, message => (
    isTextValue(message.content)
      ? message
      : {
          ...message,
          content: mapRight(message.content, block => block.type === 'tool_result' && Array.isArray(block.content)
            ? { ...block, content: mapRight(block.content, keepOrStrip) }
            : keepOrStrip(block)),
        }
  ));

  const system = Array.isArray(payload.system)
    ? mapRight(payload.system, (block, i) => (protectedSystemIndices.has(i) ? block : keepOrStrip(block)))
    : payload.system;

  const tools = payload.tools ? mapRight(payload.tools, keepOrStrip) : payload.tools;
  const cacheControl = remaining > 0 && payload.cache_control ? payload.cache_control : undefined;
  if (payload.cache_control && remaining > 0) remaining--;
  const { cache_control: _cacheControl, ...rest } = payload;

  return {
    ...rest,
    ...(tools !== undefined ? { tools } : {}),
    ...(system !== undefined ? { system } : {}),
    ...(cacheControl !== undefined ? { cache_control: cacheControl } : {}),
    messages,
  };
};
export const firstUserFingerprintNeedsPrefix = (text: TextValue): text is LazyText =>
  isLazyText(text) && inlineFingerprintBytes(text) === null;

// Billing-attribution block we drop at `system[0]` on the re-mimicry path.
// Sits BEFORE the cache breakpoint on `system[2]` so the per-request
// fingerprint bytes don't invalidate the cached identity+template prefix.
export const buildBillingBlock = (version: string, fingerprint: string): AnthropicMessagesTextBlockParam => ({
  type: 'text',
  text: `x-anthropic-billing-header: cc_version=${version}.${fingerprint}; cc_entrypoint=cli; cch=00000;`,
});
