import type { FlagDefaults } from '@floway-dev/upstream';

// No Anthropic Messages endpoint: its web search shim always engages, and only
// its role step reads the disallowed-placement rewrite. `fetch.ts` always
// sends `store: false`, and usage follows OpenAI's inclusive convention.
export const CHATGPT_DEFAULT_FLAGS: FlagDefaults = {
  'vendor-deepseek': 'unavailable',
  'vendor-qwen': 'unavailable',
  'vendor-mistral': 'unavailable',
  'anthropic-messages-web-search-shim': 'unavailable',
  'openai-responses-web-search-shim': false,
  'openai-responses-image-generation-shim': false,
  'openai-responses-compact-shim': true,
  'openai-responses-compact-decrypt': false,
  'openai-responses-collaboration-shim': true,
  'openai-responses-agent-message-shim': false,
  'openai-responses-standalone-tool-output-shim': false,
  'serialize-stream-items': false,
  'disable-reasoning-on-forced-tool-choice': false,
  'empty-tools-tool-choice-none': false,
  'openai-responses-null-unresolved-function-call-namespace': true,
  'rewrite-mid-conv-system-to-user': false,
  'rewrite-disallowed-mid-conv-system-to-user': 'unavailable',
  'rewrite-all-system-to-user': false,
  'rewrite-developer-to-system': false,
  // Codex's OpenAI Responses Lite wire carries base instructions as leading developer
  // messages. Use the same representation for system-role input.
  // https://github.com/openai/codex/blob/1f17e7512f0e47625f2cad416f14870688a99814/codex-rs/core/src/client.rs#L829-L849
  'rewrite-system-to-developer': true,
  'strip-billing-attribution': true,
  'strip-prompt-cache-key': false,
  'usage-exclusive-cached-tokens': 'unavailable',
  // Do not turn on stateless on OpenAI's official servers.
  // Intermediate results of server tools like `web_search` are stored only on
  // the server side. Therefore, turning on stateless mode would cause models to
  // lose web search results across turns.
  'openai-responses-store-false': 'unavailable',
};
