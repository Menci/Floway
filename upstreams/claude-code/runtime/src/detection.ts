import { logWarn } from './log.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';

// Decide whether an inbound /v1/messages request is already shaped like a
// real Claude Code session and can pass through unmodified, or whether it
// must be re-mimicked into canonical CC shape before reaching Anthropic.
//
// Predicate strength is the benchmark — the implementation mirrors
// sub2api's `backend/internal/service/claude_code_validator.go`:
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/claude_code_validator.go
//
// Weakening this predicate breaks plan billing in either direction:
//   - Dropping the Dice-template fallback false-negatives pre-v2.1.36 CC
//     clients (their requests carry no billing block but DO route to plan
//     billing today, confirmed by direct probing 2026-06-19). We would
//     re-mimic and replace the user's actual session fingerprint with
//     ours — fidelity loss for zero defensive benefit.
//   - Relaxing the strict gate (UA + headers + metadata.user_id) false-
//     positives non-CC traffic, which Anthropic's detector — when active —
//     downgrades to extra-usage billing.
//
// The detector's status changes without notice; the April-2026 finding keyed
// on system-prompt content and was effectively paused on 2026-06-19, but
// Anthropic can re-arm it any time.

const UA_PATTERN = /^claude-cli\/\d+\.\d+\.\d+/i;
const LEGACY_USER_ID_PATTERN = /^user_([a-fA-F0-9]{64})_account_([a-fA-F0-9-]*)_session_([a-fA-F0-9-]{36})$/;

const DICE_THRESHOLD = 0.5;

// Pre- and post-v2.1.181 CC shapes — that release renamed "interactive CLI tool" → "interactive agent".
const IDENTITY_TEMPLATES = [
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
  'You are a file search specialist for Claude Code, Anthropic\'s official CLI for Claude.',
  'You are a helpful AI assistant tasked with summarizing conversations.',
  'You are an interactive CLI tool that helps users',
  'You are an interactive agent that helps users',
] as const;

export interface ParsedUserId {
  deviceId: string;
  accountUuid: string;
  sessionId: string;
  isNewFormat: boolean;
}

// `metadata.user_id` arrives in one of two shapes:
//   - legacy (CLI < 2.1.78): user_<sha256>_account_<uuid?>_session_<uuid>
//   - new (CLI >= 2.1.78): JSON {"device_id":"…","account_uuid":"…","session_id":"…"}
// Both are valid CC identifiers; either passes detection.
export const parseMetadataUserID = (raw: string): ParsedUserId | null => {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('{')) {
    let parsed: { device_id?: unknown; account_uuid?: unknown; session_id?: unknown };
    try {
      parsed = JSON.parse(s);
    } catch {
      return null;
    }
    if (typeof parsed.device_id !== 'string' || !parsed.device_id) return null;
    if (typeof parsed.session_id !== 'string' || !parsed.session_id) return null;
    // sub2api intentionally accepts legacy-format CC sessions where the
    // account part is empty (personal accounts that never had an
    // organization UUID), so empty string is a legitimate value here, not
    // a missing-field signal.
    const accountUuid = typeof parsed.account_uuid === 'string' ? parsed.account_uuid : '';
    return {
      deviceId: parsed.device_id,
      accountUuid,
      sessionId: parsed.session_id,
      isNewFormat: true,
    };
  }
  const m = LEGACY_USER_ID_PATTERN.exec(s);
  if (!m) return null;
  return {
    deviceId: m[1]!,
    accountUuid: m[2]!,
    sessionId: m[3]!,
    isNewFormat: false,
  };
};

const normalize = (s: string): string => s.split(/\s+/).filter(Boolean).join(' ');

const bigrams = (s: string): Map<string, number> => {
  const out = new Map<string, number>();
  const runes = [...s.toLowerCase()];
  for (let i = 0; i < runes.length - 1; i++) {
    const g = runes[i]! + runes[i + 1]!;
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
};

// Precompute bigram maps for each identity template at module load — the
// templates are constant, the request-side string changes per request, so
// recomputing the template side on every detection call is wasted work.
const IDENTITY_TEMPLATE_BIGRAMS = IDENTITY_TEMPLATES.map(tpl => bigrams(normalize(tpl)));

const diceFromBigrams = (A: Map<string, number>, B: Map<string, number>): number => {
  let inter = 0;
  let total = 0;
  for (const [g, ca] of A) {
    total += ca;
    const cb = B.get(g);
    if (cb) inter += Math.min(ca, cb);
  }
  for (const cb of B.values()) total += cb;
  return total === 0 ? 0 : (2 * inter) / total;
};

const matchesAnyIdentityTemplate = (text: string): boolean => {
  const normalized = normalize(text);
  if (normalized.length < 2) return false;
  const textBigrams = bigrams(normalized);
  for (const tplBigrams of IDENTITY_TEMPLATE_BIGRAMS) {
    if (diceFromBigrams(textBigrams, tplBigrams) >= DICE_THRESHOLD) return true;
  }
  return false;
};

const looksLikeBillingBlock = (text: string): boolean =>
  text.startsWith('x-anthropic-billing-header') && text.includes('cc_entrypoint=cli');

// Real Claude Code's periodic connectivity probe carries max_tokens=1 against
// a Haiku wire model id and omits `system` and `metadata.user_id`.
const detectHaikuProbe = (upstreamModelId: string, body: AnthropicMessagesPayload<TextValue>): boolean =>
  upstreamModelId.includes('haiku') && body.max_tokens === 1;

const extractSystemTexts = (body: AnthropicMessagesPayload<TextValue>): string[] => {
  const { system } = body;
  if (!system) return [];
  if (typeof system === 'string') return [system];
  if (!Array.isArray(system)) return [];
  // Mirrors sub2api `claude_code_validator.go:175-178`: hand-crafted
  // payloads can land here with a structured `system` block whose `.text`
  // is missing or non-string, and the detector must skip those rather
  // than throw — a TypeError here would crash the inbound request before
  // any upstream call is made.
  return system.flatMap(block => (typeof block.text === 'string' && block.text.length > 0 ? [block.text] : []));
};

export interface ClaudeCodeShapedRequestInput {
  headers: Headers;
  body: AnthropicMessagesPayload<TextValue>;
  upstreamModelId: string;
}

export const isClaudeCodeShapedRequest = (input: ClaudeCodeShapedRequestInput): boolean => {
  const ua = input.headers.get('user-agent');
  if (!ua || !UA_PATTERN.test(ua)) return false;

  if (!input.headers.get('x-app')) return false;
  if (!input.headers.get('anthropic-beta')) return false;
  if (!input.headers.get('anthropic-version')) return false;

  // Real CC's periodic Haiku connectivity probe sends max_tokens=1 with the
  // required CLI headers but no system prompt or metadata.user_id.
  if (detectHaikuProbe(input.upstreamModelId, input.body)) return true;

  const systemTexts = extractSystemTexts(input.body);
  if (systemTexts.length === 0) return false;
  const systemMatches = systemTexts.some(t => looksLikeBillingBlock(t) || matchesAnyIdentityTemplate(t));
  if (!systemMatches) return false;

  const userId = input.body.metadata?.user_id;
  if (typeof userId !== 'string' || !userId) return false;
  if (!parseMetadataUserID(userId)) return false;

  return true;
};

// Credential-class terminal sentinels on the data-plane response body. Both
// signal a permanently disabled org that no retry, refresh, or re-import
// can recover — the operator must contact Anthropic. Matching the
// lowercased `error.message` substring mirrors sub2api
// `ratelimit_service.go:208-214` (400 path) and CRS
// `claudeRelayService.js:140-153` (`_isOrganizationDisabledError`, both
// 400 and 403). We match on "organization has been disabled" rather than
// CRS's slightly longer "this organization has been disabled" so a body
// that omits the leading "this" still matches (sub2api uses the shorter
// form too).
const ORG_DISABLED_400_SENTINEL = 'organization has been disabled';
const ORG_BANNED_403_SENTINEL = 'oauth authentication is currently not allowed';

interface ParsedAnthropicErrorShape {
  error?: { type?: unknown; message?: unknown };
}

export interface ClaudeCodeTerminalSentinel {
  readonly reason: 'org_disabled_400_sentinel' | 'org_banned_403_sentinel';
  readonly message: string;
}

// Returns the operator-facing terminal sentinel classification when a 400/403
// response matches one of the credential-class sentinels, or `null` otherwise.
// Non-JSON bodies or unrelated `{error:{type,message}}` payloads (such as
// `max_tokens` validation or beta-feature gating) must not trigger a flip.
export const detectClaudeCodeTerminalSentinel = (
  status: number,
  bodyText: string,
): ClaudeCodeTerminalSentinel | null => {
  if (status !== 400 && status !== 403) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    logWarn('claude_code_unparseable_error_body', { status, body_snippet: bodyText.slice(0, 256) });
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const error = (parsed as ParsedAnthropicErrorShape).error;
  if (typeof error !== 'object' || error === null) return null;
  const type = error.type;
  const message = error.message;
  if (typeof type !== 'string' || typeof message !== 'string') return null;
  const lowered = message.toLowerCase();
  if (status === 400 && type === 'invalid_request_error' && lowered.includes(ORG_DISABLED_400_SENTINEL)) {
    return {
      reason: 'org_disabled_400_sentinel',
      message: `Organization disabled by Anthropic — re-import will not recover; contact support: ${message}`,
    };
  }
  if (status === 403 && type === 'permission_error' && lowered.includes(ORG_BANNED_403_SENTINEL)) {
    return {
      reason: 'org_banned_403_sentinel',
      message: `Organization banned from OAuth by Anthropic — re-import will not recover; contact support: ${message}`,
    };
  }
  return null;
};
