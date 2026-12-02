import type { FlagDefaults } from '@floway-dev/upstream';

// Exhaustive flag defaults for Claude.ai (Claude Code) subscription
// upstreams.
//
// * `anthropic-messages-web-search-shim` stays off — Claude Code's Anthropic
//   Messages passthrough forwards caller bytes verbatim, so a gateway-side
//   shim would silently rewrite a request the operator deliberately let
//   through unchanged.
// * Anthropic Messages only: OpenAI-side flags never reach the wire, and
//   every OpenAI Responses shim always engages.
// * `strip-billing-attribution` would remove the block Anthropic bills the
//   subscription by.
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
