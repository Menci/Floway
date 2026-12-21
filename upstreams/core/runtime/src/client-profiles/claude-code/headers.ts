import type { HttpHeaderEntry } from '@floway-dev/pipeline';

// https://github.com/decolua/9router/issues/4739
export const CLAUDE_CODE_BILLING_BETA = 'claude-code-20250219';

// Pinned mimicry header surface for the Anthropic /v1/messages?beta=true call
// on a Claude Code client profile. Claude Code v2.1.333's CLI and embedded SDK
// versions are verified from its official Linux x64 package. The curated beta
// surface below remains grounded in the last captured live request; bump each
// value only with evidence for that surface.
//
// Anthropic's "third-party" detector keys on the full surface (UA, X-App,
// X-Stainless-*, anthropic-beta, anthropic-version,
// anthropic-dangerous-direct-browser-access) plus the body shape; missing any
// one is sufficient to downgrade a Sonnet/Opus call to extra-usage billing.
// 2026-06-19 probes showed the detector effectively paused, but Anthropic
// can re-arm it at any time, so we ship the full surface defensively.
//
// Casing on the wire matches what is written below: lowercase `anthropic-*`,
// `x-app`, `authorization`; mixed-case `User-Agent`, `Accept`, `Content-Type`,
// and the `X-Stainless-*` family. Both Cloudflare Workers and
// @hono/node-server preserve the casing we set on a `Headers` instance.

export const CLAUDE_CLI_VERSION = '2.1.333';

// Curated inbound header allowlist forwarded when an incoming request already
// matches genuine Claude Code traffic.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L421-L444
export const ALLOWED_PASSTHROUGH_HEADER_NAMES = [
  'accept',
  'accept-encoding',
  'accept-language',
  'anthropic-dangerous-direct-browser-access',
  'anthropic-version',
  'content-type',
  'sec-fetch-mode',
  'user-agent',
  'x-app',
  'x-claude-code-session-id',
  'x-client-request-id',
] as const;

export const ALLOWED_STAINLESS_HEADER_RE = /^x-stainless-(?:retry-count|timeout|lang|package-version|os|arch|runtime|runtime-version|helper-method)$/;

export const CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST: readonly (string | RegExp)[] = [...ALLOWED_PASSTHROUGH_HEADER_NAMES, ALLOWED_STAINLESS_HEADER_RE];

// The bundled SDK version surfaces as X-Stainless-Package-Version.
// https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.333.tgz
const STAINLESS_PACKAGE_VERSION = '0.128.0';

// Stable subset of `X-Stainless-*` headers shared across both model groups.
// `X-Stainless-OS` keeps its uppercase 'Linux' value verbatim — the real CLI
// emits it that way. `X-Stainless-Runtime-Version` is aligned with live
// `claude-cli/2.1.333` traffic (`v26.12.1`), which no longer emits
// `X-Stainless-Helper-Method`.
// https://github.com/router-for-me/CLIProxyAPI/blob/main/config.example.yaml
// https://github.com/router-for-me/CLIProxyAPI/pull/1750
const STAINLESS_BASE = {
  'X-Stainless-Lang': 'js',
  'X-Stainless-Package-Version': STAINLESS_PACKAGE_VERSION,
  'X-Stainless-OS': 'Linux',
  'X-Stainless-Arch': 'arm64',
  'X-Stainless-Runtime': 'node',
  'X-Stainless-Runtime-Version': 'v26.12.1',
  'X-Stainless-Retry-Count': '0',
  'X-Stainless-Timeout': '600',
} as const;

const BASE_HEADERS = {
  'User-Agent': `claude-cli/${CLAUDE_CLI_VERSION} (external, cli)`,
  'x-app': 'cli',
  'anthropic-dangerous-direct-browser-access': 'true',
  'anthropic-version': '2023-06-01',
  Accept: 'application/json',
  'Content-Type': 'application/json',
  ...STAINLESS_BASE,
} as const;

// `anthropic-beta` flag set carried by Sonnet/Opus Claude Code requests at
// v2.1.181, byte-for-byte aligned with a fresh capture of the live CLI on
// 2026-06-19. Sub2api's curated set
// (`backend/internal/service/constants.go` `FullClaudeCodeMimicryBetas`)
// snapshotted v2.1.161 and predates `mid-conversation-system-2026-04-07`;
// we ship the post-2.1.161 release window verbatim instead. Order matters:
// leading with `claude-code-20250219` matches the wire fixtures.
//
// `mid-conversation-system-2026-04-07` is part of the captured Claude Code
// fingerprint. Content-bearing `{role: "system"}` messages still have strict
// turn-boundary placement rules; the gateway's Anthropic Messages role
// compatibility pass handles invalid placements before this provider boundary.
//
// Two tokens from v2.1.181's beta set are intentionally NOT shipped:
//   * `redact-thinking-2026-02-12` — instructs the upstream to strip
//     thinking content from the response, which fights the gateway's
//     pass-through goal. Sub2api omits with the same rationale at
//     `claude/constants.go:78`.
//   * `summarize-connector-text-2026-03-13` — only fires under MCP
//     connector use, which our gateway does not manage. Sending it
//     without a connector wired up just adds detector keying surface.
// `oauth-2025-04-20` is intentionally NOT in the shared profile defaults:
// real `claude-cli` API-key (`x-api-key`) traffic omits it, while the
// official OAuth integration (`@floway-dev/upstream-claude-code`) appends it
// for OAuth bearer requests.
const ANTHROPIC_BETA_SONNET_OPUS = [
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'prompt-caching-scope-2026-01-05',
  'effort-2025-11-24',
  'context-management-2025-06-27',
  'extended-cache-ttl-2025-04-11',
  'mid-conversation-system-2026-04-07',
].join(',');

// Haiku ships a leaner beta set — Anthropic's detector for Haiku is looser
// but we still send the full Haiku surface for consistency and forward
// robustness against detector tightening.
const ANTHROPIC_BETA_HAIKU = [
  'claude-code-20250219',
  'fine-grained-tool-streaming-2025-05-14',
].join(',');

export const CLAUDE_CODE_HEADERS_SONNET_OPUS: Record<string, string> = {
  ...BASE_HEADERS,
  'anthropic-beta': ANTHROPIC_BETA_SONNET_OPUS,
};

export const CLAUDE_CODE_HEADERS_HAIKU: Record<string, string> = {
  ...BASE_HEADERS,
  'anthropic-beta': ANTHROPIC_BETA_HAIKU,
};

export const pickClaudeCodeHeaders = (modelId: string): Record<string, string> =>
  modelId.includes('haiku') ? CLAUDE_CODE_HEADERS_HAIKU : CLAUDE_CODE_HEADERS_SONNET_OPUS;

export interface ClaudeCodeReshapedHeadersOptions {
  readonly anthropicBeta?: readonly string[] | undefined;
  readonly stripBillingAttribution?: boolean | undefined;
  readonly sessionId?: string | undefined;
}

// Builds the wire header list for a reshaped Claude Code request: starts from
// the pinned CC mimicry headers, merges any extra caller-requested
// `anthropic-beta` opt-ins without duplicates, omits `claude-code-20250219`
// when `stripBillingAttribution` is active, and attaches
// `x-claude-code-session-id` when a synthesized session ID is supplied.
export const buildClaudeCodeReshapedHeaders = (
  modelId: string,
  options: ClaudeCodeReshapedHeadersOptions = {},
): HttpHeaderEntry[] => {
  const { anthropicBeta = [], stripBillingAttribution = false, sessionId } = options;
  const lines: [string, string][] = [];
  for (const [name, value] of Object.entries(pickClaudeCodeHeaders(modelId))) {
    const lower = name.toLowerCase();
    if (lower === 'anthropic-beta') {
      const seen = new Set<string>();
      const merged: string[] = [];
      for (const token of [...value.split(','), ...anthropicBeta]) {
        const trimmed = token.trim();
        if (trimmed.length === 0) continue;
        if (stripBillingAttribution && trimmed === CLAUDE_CODE_BILLING_BETA) continue;
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        merged.push(trimmed);
      }
      if (merged.length > 0) lines.push([name, merged.join(',')]);
      continue;
    }
    lines.push([name, value]);
  }
  if (sessionId) lines.push(['x-claude-code-session-id', sessionId]);
  return lines;
};
