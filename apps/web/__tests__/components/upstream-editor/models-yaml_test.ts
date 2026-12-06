import { describe, expect, it } from 'vitest';

import { parseModels, serializeModels } from '../../../src/components/upstream-editor/models-yaml';

const RERANK_MODEL = { upstreamModelId: 'rerank-v2', kind: 'rerank', endpoints: { rerank: {} }, rerankTarget: { protocol: 'cohere-v2' } } as const;

describe('models YAML rejection', () => {
  it('rejects a rerank model on an upstream that cannot host one', () => {
    expect(parseModels(serializeModels([{ ...RERANK_MODEL }]), 'azure').ok).toBe(false);
    expect(parseModels(serializeModels([{ ...RERANK_MODEL }]), 'custom').ok).toBe(true);
  });

  it('enforces Vertex AI model kind, endpoint, and publisher constraints', () => {
    expect(parseModels(serializeModels([{ upstreamModelId: 'gemini-2.5-pro', kind: 'chat', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } }]), 'vertex').ok).toBe(true);
    expect(parseModels(serializeModels([{ upstreamModelId: 'gemini-2.5-pro', kind: 'chat', endpoints: { openaiResponses: {} } }]), 'vertex').ok).toBe(false);
    expect(parseModels(serializeModels([{ upstreamModelId: 'text-embedding-005', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }]), 'vertex').ok).toBe(false);
    expect(parseModels(serializeModels([{ upstreamModelId: 'google/gemini-2.5-pro', kind: 'chat', endpoints: { anthropicMessages: {} } }]), 'vertex').ok).toBe(false);
    expect(parseModels(serializeModels([{ upstreamModelId: 'a/b/c', kind: 'chat', endpoints: { geminiGenerateContent: {} } }]), 'vertex').ok).toBe(false);
  });
});
