import { withOpenAIResponsesAgentMessageShim } from './agent-message-shim.ts';
import { answerWebSocketWarmup } from './answer-websocket-warmup.ts';
import { withRoleCompatibilityApplied } from './apply-role-compatibility.ts';
import { withOpenAIResponsesCollaborationShim } from './collaboration-shim.ts';
import { withOpenAIResponsesCompactShim } from './compact-shim.ts';
import { withOpenAIResponsesCustomToolShim } from './custom-tool-shim.ts';
import { withReasoningDisabledOnForcedToolChoice } from './disable-reasoning-on-forced-tool-choice.ts';
import { withStoreForcedFalse } from './force-store-false.ts';
import { withBillableUsageMetered } from './meter-billable-usage.ts';
import { withEmptyToolsToolChoiceNormalized } from './normalize-empty-tools-tool-choice.ts';
import { withUsageNormalized } from './normalize-usage.ts';
import { withUnresolvedFunctionCallNamespaceNulled } from './null-unresolved-function-call-namespace.ts';
import { withOpenAIResponsesServerToolShim } from './server-tool-shim.ts';
import { imageGenerationServerTool } from './server-tools/image-generation.ts';
import { webSearchServerTool } from './server-tools/web-search.ts';
import { withOpenAIResponsesStandaloneToolOutputShim } from './standalone-tool-output-shim.ts';
import { withPromptCacheKeyStripped } from './strip-prompt-cache-key.ts';
import type { OpenAIResponsesInterceptor } from './types.ts';
import { withVendorDeepSeekOpenAIResponsesNormalize } from './vendor-deepseek-normalize.ts';
import { withVendorQwenOpenAIResponsesNormalize } from './vendor-qwen-normalize.ts';

// Unified OpenAI Responses interceptor list. All entries are attached to every
// candidate; each interceptor's body decides whether to act (flag-gated entries
// early-return on `ctx.candidate.model.enabledFlags.has(flagId)`).
//
// Translated requests re-enter the selected target protocol's chain. The role
// compatibility entry therefore acts only when OpenAI Responses is the final target,
// after pairwise translation has finished.
//
// Order matters: earlier entries wrap later ones.
//   - answerWebSocketWarmup: runs outermost so a WebSocket `generate: false` prewarm is
//     answered before any shim or upstream call can turn it into a generation.
//   - withOpenAIResponsesAgentMessageShim: lowers `agent_message` input items
//     to framed user messages when the target is not OpenAI Responses (the
//     translators do not know the item) or `openai-responses-agent-message-shim`
//     is enabled. Runs before every other entry so none of them, nor the
//     translation performed by the terminal dispatch, sees the item.
//   - withOpenAIResponsesStandaloneToolOutputShim: lowers `function_call_output`
//     items without `call_id` to `<external_{name}>` user messages when the
//     target is not OpenAI Responses (a translated tool result must answer a
//     call) or `openai-responses-standalone-tool-output-shim` is enabled. Runs
//     before the remaining entries for the same reason as the agent-message shim.
//   - withOpenAIResponsesCompactShim: wraps the remaining shims so the action pivot
//     ('compact' → 'generate' for the inner summarization turn) is visible
//     to every downstream interceptor + the provider terminal. Also
//     responsible for inbound expansion of prior shim-encoded compaction
//     items so the upstream sees the summarized history.
//   - withOpenAIResponsesCollaborationShim: keeps one plaintext namespace around
//     the complete server-tool loop and restores client identities on egress.
//   - withOpenAIResponsesCustomToolShim: gated by
//     `openai-responses-custom-tool-shim` on native OpenAI Responses targets.
//     Lowers `custom` tool declarations, selectors, and history onto
//     single-string `{ input: string }` `function` tools across the full
//     server-tool loop and restores `custom_tool_call` items and echoes on egress.
//   - withOpenAIResponsesServerToolShim: wraps the multi-turn ReAct loop around
//     the rest of the chain.
//   - withUnresolvedFunctionCallNamespaceNulled: gated by
//     `openai-responses-null-unresolved-function-call-namespace`. Runs inside
//     the server-tool shim so each outgoing history is checked after tool
//     rewrites.
//   - withReasoningDisabledOnForcedToolChoice: gated by
//     `disable-reasoning-on-forced-tool-choice`.
//   - withEmptyToolsToolChoiceNormalized: gated by
//     `empty-tools-tool-choice-none`. Runs inside the server-tool shim so a
//     tool injected by that shim prevents the empty-list rewrite.
//   - withRoleCompatibilityApplied: applies role flags in the fixed order
//     `system → developer → system → user`; later rewrites are authoritative
//     when flags overlap, and the final step affects only mid-conversation system.
//   - withPromptCacheKeyStripped: gated by `strip-prompt-cache-key`. Drops
//     the top-level `prompt_cache_key` field for upstreams that reject it
//     as an unknown argument (e.g. Azure DeepSeek). Runs before vendor
//     normalizers so vendor-specific translation sees the already-stripped
//     canonical payload.
//   - withStoreForcedFalse: gated by `openai-responses-store-false`. Sets
//     `store: false` on the outbound wire body so a stateful upstream operates
//     in stateless mode.
//   - withBillableUsageMetered: unconditional on an OpenAI Responses target.
//     Positioned below the compact and server-tool shims so every turn they
//     compose is metered separately, and directly above `withUsageNormalized`
//     so billing reads canonical normalized usage.
//   - withUsageNormalized: unconditional on an OpenAI Responses target.
//     Normalizes cache-write field aliases and folds exclusive cached tokens
//     back into `input_tokens` before metering, translation, or client egress.
//   - withVendor*OpenAIResponsesNormalize: gated by `vendor-<X>`. Registered after
//     the role-compatibility entry so each gets the final say on the outbound wire
//     body.
export const openaiResponsesInterceptors: readonly OpenAIResponsesInterceptor[] = [
  answerWebSocketWarmup,
  withOpenAIResponsesAgentMessageShim,
  withOpenAIResponsesStandaloneToolOutputShim,
  withOpenAIResponsesCompactShim,
  withOpenAIResponsesCollaborationShim,
  withOpenAIResponsesCustomToolShim,
  withOpenAIResponsesServerToolShim([
    webSearchServerTool,
    imageGenerationServerTool,
  ]),
  withUnresolvedFunctionCallNamespaceNulled,
  withReasoningDisabledOnForcedToolChoice,
  withEmptyToolsToolChoiceNormalized,
  withRoleCompatibilityApplied,
  withPromptCacheKeyStripped,
  withStoreForcedFalse,
  withBillableUsageMetered,
  withUsageNormalized,
  withVendorDeepSeekOpenAIResponsesNormalize,
  withVendorQwenOpenAIResponsesNormalize,
];
