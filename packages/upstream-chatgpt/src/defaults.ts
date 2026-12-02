import type { FlagDefaults, FlagId } from '@floway-dev/upstream';

export const CHATGPT_DEFAULT_FLAGS: FlagDefaults = {
  'vendor-deepseek': false,
  'vendor-qwen': false,
  'vendor-mistral': false,
  'anthropic-messages-web-search-shim': false,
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
  'rewrite-disallowed-mid-conv-system-to-user': false,
  'rewrite-all-system-to-user': false,
  'rewrite-developer-to-system': false,
  // Codex's OpenAI Responses Lite wire carries base instructions as leading developer
  // messages. Use the same representation for system-role input.
  // https://github.com/openai/codex/blob/1f17e7512f0e47625f2cad416f14870688a99814/codex-rs/core/src/client.rs#L829-L849
  'rewrite-system-to-developer': true,
  'strip-billing-attribution': true,
  'strip-prompt-cache-key': false,
  'usage-exclusive-cached-tokens': false,
  // Do not turn on stateless on OpenAI's official servers.
  // Intermediate results of server tools like `web_search` are stored only on
  // the server side. Therefore, turning on stateless mode would cause models to
  // lose web search results across turns.
  'openai-responses-store-false': false,
};

// ChatGPT serves OpenAI Responses and OpenAI images only, through OpenAI's own
// dialect:
// - vendor dialects never apply;
// - without an Anthropic Messages endpoint, the Anthropic web search shim is
//   unconditional, and the invalid-placement system rewrite (read only by the
//   Anthropic Messages role compatibility step) never runs;
// - the Codex request builder always sends `store: false` (see `fetch.ts`);
// - usage follows the OpenAI convention, so cached tokens are never exclusive.
export const CHATGPT_UNAVAILABLE_FLAGS: readonly FlagId[] = [
  'vendor-deepseek',
  'vendor-qwen',
  'vendor-mistral',
  'anthropic-messages-web-search-shim',
  'rewrite-disallowed-mid-conv-system-to-user',
  'openai-responses-store-false',
  'usage-exclusive-cached-tokens',
];
