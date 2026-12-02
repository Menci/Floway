import type { FlagDefaults, FlagId } from '@floway-dev/upstream';

export const OLLAMA_DEFAULT_FLAGS: FlagDefaults = {
  'vendor-deepseek': false,
  'vendor-qwen': false,
  'vendor-mistral': false,
  'anthropic-messages-web-search-shim': true,
  'openai-responses-web-search-shim': true,
  'openai-responses-image-generation-shim': true,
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
  'rewrite-system-to-developer': false,
  'strip-billing-attribution': true,
  'strip-prompt-cache-key': false,
  'usage-exclusive-cached-tokens': false,
  // As of October 2026, Ollama silently ignores `previous_response_id`.
  // So a subsequent turn would look like a fresh context with no history to models.
  // There is no point to request stateful mode from Ollama.
  'openai-responses-store-false': true,
};

// Ollama's OpenAI-compatible routes bind each request into a fixed struct and
// convert it to its native chat API, so a vendor dialect's extra fields
// (`thinking`, `enable_thinking`, `reasoning_content`) are dropped instead of
// reaching any DeepSeek, Qwen, or Mistral API.
// https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/openai/openai.go#L98-L117
// https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L408-L428
export const OLLAMA_UNAVAILABLE_FLAGS: readonly FlagId[] = [
  'vendor-deepseek',
  'vendor-qwen',
  'vendor-mistral',
];
