import { describe, expect, it } from 'vitest';

import { parseModels, serializeModels } from '../../../src/components/upstream-editor/models-yaml';
import type { TFunction } from '../../../src/i18n/translation';
import {
  createMockUpstreamWebRegistration,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';

const RERANK_MODEL = { upstreamModelId: 'rerank-v2', kind: 'rerank', endpoints: { rerank: {} }, rerankTarget: { protocol: 'cohere-v2' } } as const;

const stubT = ((key: string, values?: Record<string, unknown>) =>
  values ? `${key}:${JSON.stringify(values)}` : key) as unknown as TFunction;

describe('models YAML rejection', () => {
  it('rejects a rerank model on an upstream whose registration omits rerank from supportedModelKinds', () => {
    const withoutRerank = createMockUpstreamWebRegistration('azure', { supportedModelKinds: ['generation'] });
    const withRerank = createMockUpstreamWebRegistration('custom', { supportedModelKinds: ['generation', 'rerank'] });

    withMockUpstreamWebRegistrations([withoutRerank, withRerank], () => {
      expect(parseModels(serializeModels([{ ...RERANK_MODEL }]), 'azure', stubT)).toEqual({
        ok: false,
        message: 'models.editor.yamlErrors.rerankRequiresCustom',
      });
      expect(parseModels(serializeModels([{ ...RERANK_MODEL }]), 'custom', stubT).ok).toBe(true);
    });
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

    const badGeneration = parseModels(
      '- upstreamModelId: embed\n  kind: embedding\n  endpoints:\n    openaiEmbeddings: {}\n  generation:\n    image_detail_original: true\n',
      'custom',
      stubT,
    );
    expect(badGeneration).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0]","reason":"generation field is only allowed when kind is \'generation\'"}',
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

    const missingImageOutput = parseModels(
      '- upstreamModelId: img-1\n  kind: generation\n  endpoints:\n    openaiChatCompletions: {}\n    openaiImagesGenerations: {}\n  generation:\n    modalities:\n      input: [text]\n      output: [text]\n',
      'custom',
      stubT,
    );
    expect(missingImageOutput).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0].generation.modalities.output","reason":"OpenAI image endpoints require \'image\' output modality"}',
    });

    const imageOnlyTextOutput = parseModels(
      '- upstreamModelId: img-2\n  kind: generation\n  endpoints:\n    openaiImagesGenerations: {}\n  generation:\n    modalities:\n      input: [text]\n      output: [text, image]\n',
      'custom',
      stubT,
    );
    expect(imageOnlyTextOutput).toEqual({
      ok: false,
      message: 'models.editor.yamlErrors.invalidItem:{"path":"models[0].generation.modalities.output","reason":"OpenAI image-only endpoints cannot declare \'text\' output modality"}',
    });
  });

  it('delegates provider-specific YAML validation to the owning registration', () => {
    const registration = createMockUpstreamWebRegistration('custom', {
      validateModelsYaml: (models, t) =>
        models.some(model => model.kind !== 'generation') ? t('mock.generationOnly') : null,
    });

    withMockUpstreamWebRegistrations([registration], () => {
      expect(parseModels(
        serializeModels([{ upstreamModelId: 'embed-1', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }]),
        'custom',
        stubT,
      )).toEqual({ ok: false, message: 'mock.generationOnly' });
      expect(parseModels(
        serializeModels([{ upstreamModelId: 'gen-1', kind: 'generation', endpoints: { openaiChatCompletions: {} } }]),
        'custom',
        stubT,
      ).ok).toBe(true);
    });
  });
});
