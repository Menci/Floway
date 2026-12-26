import type { MaybeRaw } from '@floway-dev/json-shared';

export interface OpenAIEmbeddingsPayload {
  input?: unknown;
  [key: string]: unknown;
}

// Official response from POST /v1/embeddings.
// https://github.com/openai/openai-openapi/blob/a3276900e58b8b2a92e0cb087cd2e6e005f58458/openapi.yaml
export interface OpenAIEmbedding {
  object: 'embedding';
  index: MaybeRaw<number>;
  embedding: MaybeRaw<number>[] | string;
  [key: string]: unknown;
}

export interface OpenAIEmbeddingsUsage {
  prompt_tokens: MaybeRaw<number>;
  total_tokens: MaybeRaw<number>;
  [key: string]: unknown;
}

export interface OpenAIEmbeddingsResult {
  object: 'list';
  data: OpenAIEmbedding[];
  model: string;
  usage: OpenAIEmbeddingsUsage;
  [key: string]: unknown;
}

// OpenAI-compatible embedding backends may omit `usage`.
export interface OpenAIEmbeddingsResultEx extends Omit<OpenAIEmbeddingsResult, 'usage'> {
  usage?: OpenAIEmbeddingsUsage;
}
