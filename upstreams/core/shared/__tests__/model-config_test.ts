import { describe, expect, test } from 'vitest';

import { generationField, modelsField, pricingField } from '../src/model-config.ts';

test('pricingField rejects malformed entries and duplicate coordinates', () => {
  expect(() => pricingField({ entries: [{ rates: { input_tokens: '1', ouput: 4 } }] }, 'pricing')).toThrow(Error);
  expect(() => pricingField({
    entries: [
      { rates: { input_tokens: '1' } },
      { selector: { serviceTier: 'priority' }, rates: { input_tokens: '2' } },
      { selector: { serviceTier: 'priority' }, rates: { input_tokens: '3' } },
    ],
  }, 'pricing')).toThrow(Error);
});

describe('generationField', () => {
  // Unlike reasoning.adaptive / reasoning.can_disable, `false` here is the
  // upstream stating it rejects detail 'original', not the absence of a
  // statement.
  test('preserves image_detail_original: false rather than stripping it', () => {
    const generation = generationField({ image_detail_original: false }, 'm.generation');
    expect(generation).toEqual({ image_detail_original: false });
  });

  test('rejects an effort default outside the supported list', () => {
    expect(() => generationField({ reasoning: { effort: { supported: ['low', 'high'], default: 'medium' } } }, 'm.generation'))
      .toThrow();
  });

  test('models disabling via can_disable and rejects "none" effort or standalone can_disable', () => {
    expect(generationField({
      reasoning: { effort: { supported: ['low', 'high'], default: 'high' }, can_disable: true },
    }, 'm.generation')).toEqual({
      reasoning: { effort: { supported: ['low', 'high'], default: 'high' }, can_disable: true },
    });
    expect(generationField({
      reasoning: { adaptive: true, can_disable: false },
    }, 'm.generation')).toEqual({
      reasoning: { adaptive: true },
    });
    expect(() => generationField({ reasoning: { can_disable: true } }, 'm.generation')).toThrow();
    expect(() => generationField({ reasoning: { effort: { supported: ['none', 'low'], default: 'low' } } }, 'm.generation')).toThrow();
  });

  test.each(['audio', 'image'])('preserves %s-only input in manual configuration', modality => {
    const generation = { modalities: { input: [modality], output: ['text'] } };
    expect(generationField(generation, 'm.generation')).toEqual(generation);
  });

  test('rejects an empty input list', () => {
    expect(() => generationField({ modalities: { input: [], output: ['text'] } }, 'm.generation')).toThrow();
  });
});

describe('modelsField rerank targets', () => {
  test('requires an explicit target for a rerank model', () => {
    expect(() => modelsField([{
      upstreamModelId: 'reranker',
      kind: 'rerank',
      endpoints: { rerank: {} },
    }], 'p')).toThrow();
  });

  test('validates targets against the endpoint-derived runtime kind', () => {
    expect(() => modelsField([{
      upstreamModelId: 'gen',
      kind: 'generation',
      endpoints: { openaiChatCompletions: {} },
      rerankTarget: { protocol: 'cohere-v2' },
    }], 'p')).toThrow();
    expect(() => modelsField([{
      upstreamModelId: 'reranker',
      kind: 'rerank',
      endpoints: { openaiChatCompletions: {} },
      rerankTarget: { protocol: 'cohere-v2' },
    }], 'p')).toThrow();
  });

  test('accepts an explicit generation kind when endpoints select rerank', () => {
    const [model] = modelsField([{
      upstreamModelId: 'reranker',
      kind: 'generation',
      endpoints: { rerank: {} },
      rerankTarget: { protocol: 'cohere-v2' },
    }], 'p');
    expect(model.kind).toBe('generation');
    expect(model.rerankTarget).toEqual({ protocol: 'cohere-v2' });
  });
});

test('modelsField rejects generation metadata on non-generation kinds', () => {
  expect(() => modelsField([{
    upstreamModelId: 'embed',
    kind: 'embedding',
    endpoints: { openaiEmbeddings: {} },
    generation: { image_detail_original: true },
  }], 'custom')).toThrow();
});

test('modelsField derives kind from endpoints when omitted', () => {
  const [embedding] = modelsField([{ upstreamModelId: 'e', endpoints: { openaiEmbeddings: {} } }], 'custom');
  expect(embedding.kind).toBe('embedding');
  const [image] = modelsField([{ upstreamModelId: 'i', endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} } }], 'custom');
  expect(image.kind).toBe('generation');
  const [audio] = modelsField([{ upstreamModelId: 'a', endpoints: { openaiAudioTranscriptions: {} } }], 'custom');
  expect(audio.kind).toBe('transcription');
  const [responses] = modelsField([{ upstreamModelId: 'c', endpoints: { openaiResponses: {} } }], 'custom');
  expect(responses.kind).toBe('generation');
});

describe('modelsField OpenAI image endpoint output modality invariants', () => {
  test('requires image output when an OpenAI image endpoint is declared', () => {
    expect(() => modelsField([{
      upstreamModelId: 'img-bad-only',
      kind: 'generation',
      endpoints: { openaiEmbeddings: {}, openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text'], output: ['text'] } },
    }], 'custom')).toThrow();
  });

  test('disallows text output when only OpenAI image endpoints are declared', () => {
    expect(() => modelsField([{
      upstreamModelId: 'img-no-text',
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    }], 'custom')).toThrow();
  });

  test('accepts multimodal output when Gemini GenerateContent is paired with OpenAI image endpoints', () => {
    const [model] = modelsField([{
      upstreamModelId: 'omni-dual',
      kind: 'generation',
      endpoints: { geminiGenerateContent: {}, openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    }], 'custom');
    expect(model.generation?.modalities?.output).toEqual(['text', 'image']);
  });
});
