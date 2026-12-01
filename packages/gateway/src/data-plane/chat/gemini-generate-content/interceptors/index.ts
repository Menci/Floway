import { withRoleCompatibilityApplied } from './apply-role-compatibility.ts';
import { withBillableUsageMetered } from './meter-billable-usage.ts';
import { stripSafetySettings } from './strip-safety-settings.ts';
import { stripUnsupportedPartFields } from './strip-unsupported-part-fields.ts';
import { stripUnsupportedTools } from './strip-unsupported-tools.ts';
import { suppressThoughtParts } from './suppress-thought-parts.ts';
import type { GeminiGenerateContentCountTokensInterceptor, GeminiGenerateContentInterceptor } from './types.ts';

// The strip entries clean up fields that translation cannot express; the role
// rewrite applies only when Gemini itself is the target. Both operations share
// these payload-only interceptors so they see the same upstream input.
const payloadInterceptors = [
  stripUnsupportedPartFields,
  stripUnsupportedTools,
  stripSafetySettings,
  withRoleCompatibilityApplied,
] as const;

// The full `generate` chain. Thought suppression runs after the turn: it hides
// thought summaries a translated target surfaced unless the caller opted in,
// while a native upstream decides for itself from the same flag. Billable usage
// metering runs at the end of the chain on native Gemini GenerateContent
// targets.
export const geminiGenerateContentInterceptors: readonly GeminiGenerateContentInterceptor[] = [
  ...payloadInterceptors,
  suppressThoughtParts,
  withBillableUsageMetered,
];

// countTokens reaches a native Gemini upstream when the candidate declares one
// and otherwise translates to Anthropic Messages count_tokens. It runs the same
// shape cleanups and stops before thought suppression, which inspects an event
// stream this result type cannot carry.
export const geminiGenerateContentCountTokensInterceptors: readonly GeminiGenerateContentCountTokensInterceptor[] =
  payloadInterceptors;
