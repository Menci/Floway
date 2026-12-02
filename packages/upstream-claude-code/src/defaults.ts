import type { FlagDefaults } from '@floway-dev/upstream';

// Exhaustive flag defaults for Claude.ai (Claude Code) subscription
// upstreams.
//
// * `anthropic-messages-web-search-shim` stays off — Claude Code's Anthropic
//   Messages passthrough forwards caller bytes verbatim, so a gateway-side
//   shim would silently rewrite a request the operator deliberately let
//   through unchanged.
//
// Claude Code serves Anthropic Messages only, which makes these unavailable:
// - vendor dialects, OpenAI request fields, and OpenAI role rewrites never
//   reach its wire;
// - without an OpenAI Responses endpoint, every OpenAI Responses shim
//   (including compaction, which callers then always get synthesized) is
//   unconditional, so compaction decryption never runs;
// - Anthropic Messages usage is metered natively, so the cached-token
//   declaration never applies;
// - the `x-anthropic-billing-header:` block from Claude Code clients IS the
//   input Anthropic reads to bill the request against the user's
//   subscription, so stripping it always routes billing away from the plan.
export const CLAUDE_CODE_DEFAULT_FLAGS: FlagDefaults = {
  'vendor-deepseek': 'unavailable',
  'vendor-qwen': 'unavailable',
  'vendor-mistral': 'unavailable',
  'anthropic-messages-web-search-shim': false,
  'openai-responses-web-search-shim': 'unavailable',
  'openai-responses-image-generation-shim': 'unavailable',
  'openai-responses-compact-shim': 'unavailable',
  'openai-responses-compact-decrypt': 'unavailable',
  'openai-responses-collaboration-shim': true,
  'openai-responses-agent-message-shim': 'unavailable',
  'openai-responses-standalone-tool-output-shim': 'unavailable',
  'serialize-stream-items': false,
  'disable-reasoning-on-forced-tool-choice': false,
  'empty-tools-tool-choice-none': false,
  'openai-responses-null-unresolved-function-call-namespace': 'unavailable',
  'rewrite-mid-conv-system-to-user': false,
  'rewrite-disallowed-mid-conv-system-to-user': true,
  'rewrite-all-system-to-user': false,
  'rewrite-developer-to-system': 'unavailable',
  'rewrite-system-to-developer': 'unavailable',
  'strip-billing-attribution': 'unavailable',
  'strip-prompt-cache-key': 'unavailable',
  'usage-exclusive-cached-tokens': 'unavailable',
  'openai-responses-store-false': 'unavailable',
};
