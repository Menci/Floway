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
