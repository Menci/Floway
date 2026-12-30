import type { SidecarCodec } from './round-trip/codec.ts';
import type { BudgetToEffortThresholds } from './shared/reasoning-budget.ts';
import type { LazyTextBlobStore } from '@floway-dev/json-shared';
import type { ProtocolFrame } from '@floway-dev/protocols/common';

export interface TranslateOptions {
  readonly sidecarCodec: SidecarCodec;
  // Backing blob store used when translation must unspill `LazyText` values
  // (authenticated round-trip sidecar verification/slicing, non-canonical
  // `data:` URLs, and Gemini tool-result text parsed as JSON).
  readonly fileStore?: LazyTextBlobStore | undefined;
  // Fallback output token ceiling (model limit or operator override). A target
  // that requires a ceiling uses it when the source stated none.
  readonly fallbackMaxOutputTokens?: number | undefined;
  // The target model ID, when the caller knows it. A Gemini GenerateContent
  // target falls back to it when the first stream frame omits `modelVersion`.
  readonly fallbackModel?: string | undefined;
  // Upper-bound token thresholds mapping numeric reasoning budgets onto
  // OpenAI effort tiers (`low` / `medium` / `high` / `xhigh`).
  readonly budgetToEffortThresholds?: BudgetToEffortThresholds | undefined;
  // Strategy for non-text attachments in translated OpenAI Chat Completions
  // `tool` messages (defaults to `'hoist-to-user'`, moving them into a
  // trailing `user` message).
  readonly openaiChatCompletionsToolResultMedia?: 'hoist-to-user' | 'inline' | undefined;
  // Strategy for translated Gemini `model` turns with `functionCall` parts
  // lacking a native `thoughtSignature` (defaults to `'skip-sentinel'`,
  // attaching `SKIP_THOUGHT_SIGNATURE_VALIDATOR` to the first call in the turn).
  readonly geminiGenerateContentMissingThoughtSignature?: 'skip-sentinel' | 'omit' | undefined;
  // Reasoning text field emitted on translated OpenAI Chat Completions deltas
  // (defaults to `'reasoning_text'`).
  readonly openaiChatCompletionsReasoningTextField?: 'reasoning_text' | 'reasoning_content' | 'reasoning' | undefined;
  // Round-trip sidecar carrier emitted on translated OpenAI Chat Completions
  // responses (defaults to `'reasoning_details'`, the only mode that also emits
  // `reasoning.summary` entries; `'off'` omits sidecars).
  readonly openaiChatCompletionsRoundTripSidecar?: 'reasoning_details' | 'reasoning_opaque' | 'thinking_blocks' | 'off' | undefined;
}

export type ApiErrorTranslator = (status: number, body: unknown) => {
  readonly status: number;
  readonly body: unknown;
} | undefined;

export interface TranslateTrip<TargetPayload, SourceEvent, TargetEvent> {
  readonly type: 'trip';
  readonly target: TargetPayload;
  readonly events: (frames: AsyncIterable<ProtocolFrame<TargetEvent>>) => AsyncIterable<ProtocolFrame<SourceEvent>>;
  readonly error: ApiErrorTranslator;
}

export interface TranslateInputError {
  readonly type: 'input-error';
  readonly message: string;
  readonly param?: string;
  readonly code?: string;
}

export type Translator<SourcePayload, SourceEvent, TargetPayload, TargetEvent> = (
  payload: SourcePayload,
  options: TranslateOptions,
) => Promise<TranslateTrip<TargetPayload, SourceEvent, TargetEvent> | TranslateInputError>;
