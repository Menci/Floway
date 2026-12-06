import { describe, expect, it } from 'vitest';

import { modelsAreValid } from '../../../src/components/upstream-editor/model-validation';

describe('manual model validation', () => {
  it('rejects the same incomplete identities and endpoint contracts as the gateway', () => {
    expect(modelsAreValid([{ upstreamModelId: '', kind: 'chat', endpoints: { openaiChatCompletions: {} } }], 'custom')).toBe(false);
    expect(modelsAreValid([{ upstreamModelId: 'ranker', kind: 'rerank', endpoints: { rerank: {} } }], 'custom')).toBe(false);
    expect(modelsAreValid([{
      upstreamModelId: 'ranker',
      kind: 'rerank',
      endpoints: { rerank: {} },
      rerankTarget: { protocol: 'cohere-v2' },
    }], 'custom')).toBe(true);
  });

  it('validates Vertex AI model ids, chat-only kind, endpoints, and Anthropic publisher', () => {
    expect(modelsAreValid([{ upstreamModelId: 'gemini-2.5-pro', kind: 'chat', endpoints: { geminiGenerateContent: {} } }], 'vertex')).toBe(true);
    expect(modelsAreValid([{ upstreamModelId: 'anthropic/claude-sonnet-4-5@20250929', kind: 'chat', endpoints: { anthropicMessages: {} } }], 'vertex')).toBe(true);
    expect(modelsAreValid([{ upstreamModelId: 'a/b/c', kind: 'chat', endpoints: { geminiGenerateContent: {} } }], 'vertex')).toBe(false);
    expect(modelsAreValid([{ upstreamModelId: 'gemini-2.5-pro', kind: 'chat', endpoints: { openaiResponses: {} } }], 'vertex')).toBe(false);
    expect(modelsAreValid([{ upstreamModelId: 'google/gemini-2.5-pro', kind: 'chat', endpoints: { anthropicMessages: {} } }], 'vertex')).toBe(false);
  });
});
