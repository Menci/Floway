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
  // The upstream's own output limit, when the operator knows it. A target that
  // requires a ceiling uses it when the source stated none.
  readonly fallbackMaxOutputTokens?: number | undefined;
  // The target model ID, when the caller knows it. A Gemini GenerateContent
  // target falls back to it when the first stream frame omits `modelVersion`.
  readonly fallbackModel?: string | undefined;
  // Upper-bound token thresholds mapping numeric reasoning budgets onto
  // OpenAI effort tiers (`low` / `medium` / `high` / `xhigh`).
  readonly budgetToEffortThresholds?: BudgetToEffortThresholds | undefined;
  // Controls whether non-text attachments inside translated OpenAI Chat
  // Completions `tool` messages are hoisted to a trailing `user` message or
  // kept inline as content parts inside the `tool` message.
  readonly openaiChatCompletionsToolResultMedia?: 'hoist-to-user' | 'inline' | undefined;
  // Controls whether top-level union tool schemas (`oneOf` / `anyOf` / `allOf`)
  // targeting Anthropic Messages are wrapped in an object envelope or passed
  // through natively.
  readonly anthropicMessagesTopLevelUnionToolSchema?: 'native' | 'envelope' | undefined;
  // Controls how non-Anthropic reasoning settings project onto Anthropic
  // Messages `thinking` and `output_config.effort`.
  readonly anthropicMessagesThinkingModeTranslation?: 'auto' | 'adaptive' | 'budget-only' | 'effort-only' | undefined;
  // Controls whether non-Gemini reasoning settings project onto Gemini
  // `thinkingBudget`, `thinkingLevel`, or auto-selected per source shape.
  readonly geminiGenerateContentThinkingControlStyle?: 'auto' | 'budget' | 'level' | undefined;
  // Controls whether migrated/synthetic Gemini `functionCall` parts without a
  // native `thoughtSignature` attach `skip_thought_signature_validator` or omit
  // the field.
  readonly geminiGenerateContentMissingThoughtSignature?: 'skip-sentinel' | 'omit' | undefined;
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
