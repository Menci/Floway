// Shared model endpoint types and their intrinsic kind projection.
// Upstream projection lives in upstreams/*/runtime/, catalog merging in
// gateway/catalog/, and endpoint dispatch in gateway/data-plane/.

// High-level endpoint-family discriminator. A model belongs to exactly one
// kind; cross-cutting generation capabilities (input/output modalities,
// reasoning, structured outputs) live on `GenerationModelInfo`.
//
// `generation` unifies conversational chat, text completion, and image
// generation models — they share protocols (`geminiGenerateContent`),
// bidirectional translation (`geminiGenerateContent` <-> OpenAI Images), and
// token-based multimodal billing, differing only by their declared endpoints
// and input/output modalities.
//
// Add a value here only when we actually route that endpoint family — do not
// pre-declare future capabilities.
export const MODEL_KINDS = ['generation', 'embedding', 'rerank', 'transcription', 'decision'] as const;
export type ModelKind = typeof MODEL_KINDS[number];

export const parseModelKind = (value: unknown, label = 'model kind'): ModelKind => {
  if (typeof value === 'string' && (MODEL_KINDS as readonly string[]).includes(value)) return value as ModelKind;
  throw new Error(`${label} is invalid: ${JSON.stringify(value)}`);
};

// Structured endpoint map. A key being present means the model is served by
// that endpoint; its value object carries endpoint-specific metadata, if any.
// Sub-paths derived from a base endpoint
// (`/messages/count_tokens` from `anthropicMessages`, `/responses/compact`
// from `openaiResponses`) are not modeled separately — presence of the base
// endpoint implies them.
export interface ModelEndpoints {
  // OpenAI text completions (`/v1/completions`). Passthrough only — we
  // never translate it to or from the four conversational chat endpoints below,
  // so it has no endpoint-specific metadata. Orthogonal to `openaiChatCompletions`:
  // a model can declare any non-empty subset.
  openaiCompletions?: {};
  openaiChatCompletions?: {};
  openaiResponses?: {};
  anthropicMessages?: {};
  // Gemini's native `models/{model}:generateContent` REST surface, including
  // the streaming and countTokens actions that share its path shape.
  geminiGenerateContent?: {};
  openaiEmbeddings?: {};
  openaiImagesGenerations?: {};
  openaiImagesEdits?: {};
  openaiAudioTranscriptions?: {};
  rerank?: {};
  // Decision models answer typed questions with probabilities instead of
  // generating text. The family name follows `rerank`: the wire dialect is a
  // per-model `DecisionTarget`, not the endpoint key, because the same model
  // family is reachable over more than one dialect.
  decision?: {};
}

// Names a single endpoint within ModelEndpoints — used where one endpoint is
// addressed by identity rather than as a presence map.
export type ModelEndpointKey = keyof ModelEndpoints;

export const GENERATION_ENDPOINT_KEYS = [
  'openaiCompletions',
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
  'openaiImagesGenerations',
  'openaiImagesEdits',
] as const satisfies readonly ModelEndpointKey[];

export type GenerationEndpointKey = (typeof GENERATION_ENDPOINT_KEYS)[number];

// Translatable conversational endpoints (Chat Completions, Responses,
// Anthropic Messages, Gemini GenerateContent). `openaiCompletions` is
// passthrough-only and excluded here.
export const CHAT_ENDPOINT_KEYS = [
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
] as const satisfies readonly GenerationEndpointKey[];

export type ChatEndpointKey = (typeof CHAT_ENDPOINT_KEYS)[number];

export const IMAGE_ENDPOINT_KEYS = [
  'openaiImagesGenerations',
  'openaiImagesEdits',
] as const satisfies readonly GenerationEndpointKey[];

export type ImageEndpointKey = (typeof IMAGE_ENDPOINT_KEYS)[number];

export const hasChatEndpoint = (endpoints: ModelEndpoints): boolean =>
  CHAT_ENDPOINT_KEYS.some(key => endpoints[key] !== undefined);

export const hasTextGenerationEndpoint = (endpoints: ModelEndpoints): boolean =>
  endpoints.openaiCompletions !== undefined || hasChatEndpoint(endpoints);

export const hasImageEndpoint = (endpoints: ModelEndpoints): boolean =>
  IMAGE_ENDPOINT_KEYS.some(key => endpoints[key] !== undefined);

// Derive the high-level model kind from the supported endpoints.
// `openaiEmbeddings` implies embedding, `rerank` implies rerank,
// `openaiAudioTranscriptions` implies transcription, `decision` implies
// decision, and all text/chat/image generation protocols imply generation.
// Mixed endpoint sets use this first-match order for the single kind while
// dispatch continues to narrow on each endpoint's presence.
export const kindForEndpoints = (endpoints: ModelEndpoints): ModelKind => {
  if (endpoints.openaiEmbeddings) return 'embedding';
  if (endpoints.rerank) return 'rerank';
  if (endpoints.openaiAudioTranscriptions) return 'transcription';
  if (endpoints.decision) return 'decision';
  return 'generation';
};
