import { withRoleCompatibilityApplied } from './apply-role-compatibility.ts';
import { withReasoningDisabledOnForcedToolChoice } from './disable-reasoning-on-forced-tool-choice.ts';
import { withUsageStreamOptionsIncluded } from './include-usage-stream-options.ts';
import { withBillableUsageMetered } from './meter-billable-usage.ts';
import { withEmptyToolsToolChoiceNormalized } from './normalize-empty-tools-tool-choice.ts';
import { withUsageNormalized } from './normalize-usage.ts';
import { withPromptCacheKeyStripped } from './strip-prompt-cache-key.ts';
import type { OpenAIChatCompletionsInterceptor } from './types.ts';
import { withVendorDeepSeekOpenAIChatCompletionsNormalize } from './vendor-deepseek-normalize.ts';
import { withVendorMistralOpenAIChatCompletionsNormalize } from './vendor-mistral-normalize.ts';
import { withVendorQwenOpenAIChatCompletionsNormalize } from './vendor-qwen-normalize.ts';

// Unified OpenAI Chat Completions interceptor list. All entries are attached to
// every candidate; each interceptor's body decides whether to act (flag-gated
// entries early-return on `ctx.candidate.model.enabledFlags.has(flagId)`).
//
// Translated requests re-enter the selected target protocol's chain. The role
// compatibility entry therefore acts only when OpenAI Chat Completions is the final
// target, after pairwise translation has finished.
//
//   - withUsageStreamOptionsIncluded: unconditional. Forces
//     `stream_options.include_usage: true` so the upstream emits usage frames.
//   - withReasoningDisabledOnForcedToolChoice: gated by
//     `disable-reasoning-on-forced-tool-choice`. Emits the gateway's canonical
//     "no reasoning" sentinel only; vendor wire form is the vendor's job.
//   - withEmptyToolsToolChoiceNormalized: gated by
//     `empty-tools-tool-choice-none`. Makes an explicitly empty tool list use
//     the target protocol's no-tool choice.
//   - withRoleCompatibilityApplied: `rewrite-all-system-to-user` takes precedence.
//     Otherwise, applies role flags in the fixed order
//     `system → developer → system → user`; later rewrites are authoritative
//     when flags overlap, and the final step affects only mid-conversation system.
//   - withPromptCacheKeyStripped: gated by `strip-prompt-cache-key`. Drops
//     the top-level `prompt_cache_key` field for upstreams that reject it as
//     an unknown argument (e.g. Azure DeepSeek). Runs before vendor
//     normalizers so vendor-specific translation sees the already-stripped
//     canonical payload.
//   - withBillableUsageMetered: unconditional on an OpenAI Chat Completions
//     target. Registered immediately before `withUsageNormalized` so that on
//     the inbound path it runs right after usage normalization, billing the
//     canonical OpenAI shape rather than raw upstream dialects.
//   - withUsageNormalized: unconditional. Registered near the end of the chain
//     (before the vendor normalizers) so on the inbound stream it runs first
//     after vendor delta rewrites, normalizing flat cache/reasoning fields,
//     exclusive cached-token accounting, and carrier-chunk placement before
//     metering, translation, or client egress observes the events.
//   - withVendor*OpenAIChatCompletionsNormalize: gated by `vendor-<X>`. Registered
//     LAST so that on the outbound path each gets the final say on the wire
//     body and on the inbound path each gets the first say on the upstream
//     stream — the generic interceptors above only see OpenAI-canonical form.
//     Vendor flags are mutually exclusive in practice, but the interceptors
//     are independent and run in declared order if more than one is somehow
//     enabled.
export const openaiChatCompletionsInterceptors: readonly OpenAIChatCompletionsInterceptor[] = [
  withUsageStreamOptionsIncluded,
  withReasoningDisabledOnForcedToolChoice,
  withEmptyToolsToolChoiceNormalized,
  withRoleCompatibilityApplied,
  withPromptCacheKeyStripped,
  withBillableUsageMetered,
  withUsageNormalized,
  withVendorDeepSeekOpenAIChatCompletionsNormalize,
  withVendorQwenOpenAIChatCompletionsNormalize,
  withVendorMistralOpenAIChatCompletionsNormalize,
];
