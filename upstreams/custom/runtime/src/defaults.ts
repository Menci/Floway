import type { FlagDefaults } from '@floway-dev/upstream';

// Exhaustive flag defaults for configurable custom HTTP upstreams.
export const CUSTOM_DEFAULT_FLAGS: FlagDefaults = {
  'vendor-deepseek': false,
  'vendor-qwen': false,
  'vendor-mistral': false,
  'anthropic-messages-web-search-shim': true,
  'openai-responses-web-search-shim': true,
  'openai-responses-image-generation-shim': true,
  'openai-responses-compact-shim': true,
  'openai-responses-compact-decrypt': false,
  'openai-responses-collaboration-shim': true,
  // Most OpenAI-compatible custom upstreams reject `type: "custom"` tools on
  // Chat Completions and Responses; operators targeting official OpenAI can
  // toggle this off alongside the other compatibility shims.
  'custom-tool-shim': true,
  'openai-responses-agent-message-shim': false,
  'openai-responses-standalone-tool-output-shim': false,
  'serialize-stream-items': false,
  'disable-reasoning-on-forced-tool-choice': false,
  'empty-tools-tool-choice-none': false,
  'openai-responses-null-unresolved-function-call-namespace': true,
  'rewrite-mid-conv-system-to-user': false,
  'rewrite-disallowed-mid-conv-system-to-user': false,
  'rewrite-developer-to-system': false,
  'rewrite-system-to-developer': false,
  // `x-anthropic-billing-header:` from Claude Code clients is meaningful
  // only to the Anthropic subscription endpoint; strip it here so it
  // does not pollute the upstream's prompt-cache key.
  'strip-billing-attribution': true,
  'strip-prompt-cache-key': false,
  'usage-exclusive-cached-tokens': false,
  'openai-responses-store-false': false,
};
