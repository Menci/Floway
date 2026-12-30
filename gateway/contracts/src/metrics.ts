import type { ModelPricing } from '@floway-dev/pricing';

// Model identity computed by gateway metering for each dispatched attempt so
// usage, dump, and pricing share one attribution record.
export interface MeteredModelIdentity {
  model: string;
  upstream: string;
  pricing: ModelPricing | null;
}

// `chat`, `text_completion`, and `embeddings` are the OTel `gen_ai.operation.name`
// well-known values we route; `image_generation`, `image_edit`, `rerank`,
// `audio_speech`, `audio_transcription`, and `decision` are gateway-defined
// extensions for concrete endpoints not covered by OTel. Extend only when a
// new route lands — no wildcard string.
// OTel canonical set:
// https://github.com/open-telemetry/semantic-conventions/blob/v1.37.0/docs/gen-ai/gen-ai-spans.md#gen_aioperationname
const PERFORMANCE_OPERATIONS = [
  'chat',
  'text_completion',
  'embeddings',
  'image_generation',
  'image_edit',
  'rerank',
  'audio_speech',
  'audio_transcription',
  'decision',
] as const;
export type PerformanceOperation = typeof PERFORMANCE_OPERATIONS[number];

export const parsePerformanceOperation = (value: unknown): PerformanceOperation => {
  if (typeof value === 'string' && (PERFORMANCE_OPERATIONS as readonly string[]).includes(value)) return value as PerformanceOperation;
  throw new TypeError(`Invalid performance operation: ${JSON.stringify(value)}`);
};

export interface PerformanceMetricsContext {
  keyId: string;
  model: string;
  upstream: string;
  operation: PerformanceOperation;
  runtimeLocation: string;
}

export const currentHour = (): string => new Date().toISOString().slice(0, 13);
