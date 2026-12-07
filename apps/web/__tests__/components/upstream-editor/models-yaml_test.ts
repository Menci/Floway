import { describe, expect, it } from 'vitest';

import { parseModels, serializeModels } from '../../../src/components/upstream-editor/models-yaml';
import type { TFunction } from '../../../src/i18n/translation';

const RERANK_MODEL = { upstreamModelId: 'rerank-v2', kind: 'rerank', endpoints: { rerank: {} }, rerankTarget: { protocol: 'cohere-v2' } } as const;

const stubT = ((key: string, values?: Record<string, unknown>) => {
  if (key === 'models.editor.vertexModelIdInvalid') return 'Enter a bare model ID or `publisher/model`.';
  if (key === 'models.editor.vertexAnthropicPublisher') return 'Requires an `anthropic/` publisher prefix.';
  return values ? `${key}:${JSON.stringify(values)}` : key;
}) as unknown as TFunction;

describe('models YAML rejection', () => {
  it('rejects a rerank model on an upstream that cannot host one with a localized key', () => {
    const rejected = parseModels(serializeModels([{ ...RERANK_MODEL }]), 'azure', stubT);
    expect(rejected).toEqual({ ok: false, message: 'models.editor.yamlErrors.rerankRequiresCustom' });
    expect(parseModels(serializeModels([{ ...RERANK_MODEL }]), 'custom', stubT).ok).toBe(true);
  });

  it('localizes YAML syntax, non-array, and schema item errors without leaking internal prefixes or ===', () => {
    const syntax = parseModels('- a: [1, 2', 'custom', stubT);
    expect(syntax.ok).toBe(false);
    if (!syntax.ok) {
      expect(syntax.message.startsWith('models.editor.yamlErrors.invalidSyntax:')).toBe(true);
      expect(syntax.message).not.toContain('\n');
    }

    expect(parseModels('upstreamModelId: gpt-5', 'custom', stubT)).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.notArray',
    });

    const badChat = parseModels(
      '- upstreamModelId: embed\n  kind: embedding\n  endpoints:\n    openaiEmbeddings: {}\n  chat:\n    image_detail_original: true\n',
      'custom',
      stubT,
    );
    expect(badChat).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0]","reason":"chat field is only allowed when kind is \'chat\'"}',
    });

    const badPath = parseModels(
      '- upstreamModelId: rerank-v2\n  kind: rerank\n  endpoints:\n    rerank: {}\n  rerankTarget:\n    protocol: cohere-v2\n    path: relative\n',
      'custom',
      stubT,
    );
    expect(badPath).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0].rerankTarget.path","reason":"must start with \\"/\\""}',
    });
  });

  it('enforces Vertex AI model kind, endpoint, and publisher constraints using localized keys', () => {
    expect(parseModels(serializeModels([{ upstreamModelId: 'gemini-2.5-pro', kind: 'chat', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } }]), 'vertex', stubT).ok).toBe(true);
    expect(parseModels(serializeModels([{ upstreamModelId: 'gemini-2.5-pro', kind: 'chat', endpoints: { openaiResponses: {} } }]), 'vertex', stubT)).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0].endpoints","reason":"models.editor.vertexEndpointsInvalid"}',
    });
    expect(parseModels(serializeModels([{ upstreamModelId: 'text-embedding-005', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }]), 'vertex', stubT)).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0].kind","reason":"models.editor.vertexChatOnly"}',
    });
    expect(parseModels(serializeModels([{ upstreamModelId: 'google/gemini-2.5-pro', kind: 'chat', endpoints: { anthropicMessages: {} } }]), 'vertex', stubT)).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0].endpoints","reason":"Requires an anthropic/ publisher prefix."}',
    });
    expect(parseModels(serializeModels([{ upstreamModelId: 'a/b/c', kind: 'chat', endpoints: { geminiGenerateContent: {} } }]), 'vertex', stubT)).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0].upstreamModelId","reason":"Enter a bare model ID or publisher/model."}',
    });
  });
});
