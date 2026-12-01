import { completeUsage } from './response-resource.ts';
import type {
  ClientOpenAIResponsesCompaction,
  OpenAIResponsesCompactionResultEx,
} from '@floway-dev/protocols/openai-responses';

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2384-L2429
const missingUsage = (): never => {
  throw new TypeError('OpenAI Responses compaction upstream reported no token usage; the compaction resource requires it');
};

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L3935-L4008
export const completeOpenAIResponsesCompaction = (
  upstream: OpenAIResponsesCompactionResultEx,
  createdAt: number,
): ClientOpenAIResponsesCompaction => ({
  ...upstream,
  object: 'response.compaction',
  created_at: createdAt,
  usage: completeUsage(upstream.usage ?? missingUsage()),
});
