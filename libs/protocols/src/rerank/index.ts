export const RERANK_PROTOCOLS = [
  'cohere-v1',
  'cohere-v2',
  'jina-v1',
  'voyage-v1',
  'dashscope-compatible',
  'dashscope-native',
] as const;

export type RerankProtocol = typeof RERANK_PROTOCOLS[number];
export type RerankSourceProtocol = Exclude<RerankProtocol, 'dashscope-compatible' | 'dashscope-native'>;

export type RerankInput = string | Record<string, unknown>;

export interface CanonicalRerankRequest {
  sourceProtocol: RerankSourceProtocol;
  raw: Record<string, unknown>;
  query: RerankInput;
  documents: RerankInput[];
  topN?: number;
  returnDocuments?: boolean;
  rankFields?: string[];
  maxChunksPerDocument?: number;
  maxTokensPerDocument?: number;
  priority?: number;
  truncation?: boolean;
  maxDocumentLength?: number;
  returnEmbeddings?: boolean;
}

export interface CanonicalRerankResult {
  index: number;
  relevanceScore: number;
  document?: RerankInput;
  embedding?: number[];
}

export interface CanonicalRerankResponse {
  raw: Record<string, unknown>;
  id?: string;
  model?: string;
  results: CanonicalRerankResult[];
  totalTokens?: number;
  searchUnits?: number;
}

export interface ParsedRerankRequest {
  model: string;
  request: CanonicalRerankRequest;
}

export { DEFAULT_RERANK_PATHS } from './default-paths.ts';
export type {
  CohereErrorBody,
  CohereErrorBodyEx,
  JinaErrorBody,
  JinaErrorBodyEx,
  JinaFieldError,
  RerankErrorBody,
  VoyageErrorBody,
  VoyageErrorBodyEx,
} from './error.ts';
