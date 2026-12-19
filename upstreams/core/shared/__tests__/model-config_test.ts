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
  // Unlike reasoning.adaptive / reasoning.mandatory, `false` here is the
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
      endpoints: { openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text'], output: ['text'] } },
    }], 'custom')).toThrow(/OpenAI image endpoints require 'image' output modality/);

    expect(() => modelsField([{
      upstreamModelId: 'img-bad-mixed',
      kind: 'generation',
      endpoints: { openaiChatCompletions: {}, openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text'] } },
    }], 'custom')).toThrow(/OpenAI image endpoints require 'image' output modality/);
  });

  test('disallows text output when only OpenAI image endpoints are declared', () => {
    expect(() => modelsField([{
      upstreamModelId: 'img-no-text',
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    }], 'custom')).toThrow(/OpenAI image-only endpoints cannot declare 'text' output modality/);
  });

  test('accepts image-only and multimodal output when Gemini GenerateContent is paired with OpenAI image endpoints', () => {
    const models = modelsField([
      {
        upstreamModelId: 'banana-dual',
        kind: 'generation',
        endpoints: { geminiGenerateContent: {}, openaiImagesGenerations: {} },
        generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
      },
      {
        upstreamModelId: 'omni-dual',
        kind: 'generation',
        endpoints: { geminiGenerateContent: {}, openaiImagesGenerations: {} },
        generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
      },
    ], 'custom');
    expect(models.map(m => m.generation?.modalities?.output)).toEqual([['image'], ['text', 'image']]);
  });
});
