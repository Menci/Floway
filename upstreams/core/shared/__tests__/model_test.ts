import { describe, expect, it } from 'vitest';

import {
  effectiveOutputModalities,
  modelSupportsImageOutput,
  modelSupportsTextChat,
  modelSupportsTextOutput,
  outputModalityConstraintsForEndpoints,
  reconcileGenerationForEndpoints,
  validateOutputModalitiesForEndpoints,
} from '../src/model.ts';

describe('generation output modality and capability predicates', () => {
  it('derives effective output modalities from explicit metadata or endpoint defaults', () => {
    expect(effectiveOutputModalities({
      kind: 'generation',
      endpoints: { geminiGenerateContent: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    })).toEqual(['text', 'image']);

    expect(effectiveOutputModalities({
      kind: 'generation',
      endpoints: { openaiChatCompletions: {} },
    })).toEqual(['text']);

    expect(effectiveOutputModalities({
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
    })).toEqual(['image']);

    expect(effectiveOutputModalities({
      kind: 'generation',
      endpoints: { openaiChatCompletions: {}, openaiImagesGenerations: {} },
    })).toEqual(['text', 'image']);

    expect(effectiveOutputModalities({
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    })).toEqual([]);
  });

  it('distinguishes text output, image output, and text chat across endpoint and modality combinations', () => {
    const multimodal = {
      kind: 'generation' as const,
      endpoints: { geminiGenerateContent: {} },
      generation: { modalities: { input: ['text', 'image'] as const, output: ['text', 'image'] as const } },
    };
    expect(modelSupportsTextOutput(multimodal)).toBe(true);
    expect(modelSupportsImageOutput(multimodal)).toBe(true);
    expect(modelSupportsTextChat(multimodal)).toBe(true);

    const imageOnlyGemini = {
      kind: 'generation' as const,
      endpoints: { geminiGenerateContent: {} },
      generation: { modalities: { input: ['text', 'image'] as const, output: ['image'] as const } },
    };
    expect(modelSupportsTextOutput(imageOnlyGemini)).toBe(false);
    expect(modelSupportsImageOutput(imageOnlyGemini)).toBe(true);
    expect(modelSupportsTextChat(imageOnlyGemini)).toBe(false);

    const completionsOnly = {
      kind: 'generation' as const,
      endpoints: { openaiCompletions: {} },
    };
    expect(modelSupportsTextOutput(completionsOnly)).toBe(true);
    expect(modelSupportsImageOutput(completionsOnly)).toBe(false);
    expect(modelSupportsTextChat(completionsOnly)).toBe(false);
  });

  it('derives constraints, validates, and reconciles output modalities for OpenAI image endpoints', () => {
    expect(outputModalityConstraintsForEndpoints({ geminiGenerateContent: {} })).toEqual({ required: [], forbidden: [] });
    expect(outputModalityConstraintsForEndpoints({ openaiImagesGenerations: {} })).toEqual({ required: ['image'], forbidden: ['text'] });
    expect(outputModalityConstraintsForEndpoints({ geminiGenerateContent: {}, openaiImagesGenerations: {} })).toEqual({ required: ['image'], forbidden: [] });

    expect(validateOutputModalitiesForEndpoints({ openaiImagesGenerations: {} }, ['text'])).toBe('missing-image-output');
    expect(validateOutputModalitiesForEndpoints({ openaiImagesGenerations: {} }, ['text', 'image'])).toBe('unexpected-text-output');
    expect(validateOutputModalitiesForEndpoints({ openaiImagesGenerations: {} }, ['image'])).toBeNull();
    expect(validateOutputModalitiesForEndpoints({ geminiGenerateContent: {}, openaiImagesGenerations: {} }, ['text', 'image'])).toBeNull();

    expect(reconcileGenerationForEndpoints(
      { modalities: { input: ['text', 'image'], output: ['text'] } },
      { openaiChatCompletions: {}, openaiImagesGenerations: {} },
    )).toEqual({ modalities: { input: ['text', 'image'], output: ['text', 'image'] } });

    expect(reconcileGenerationForEndpoints(
      { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
      { openaiImagesGenerations: {} },
    )).toEqual({ modalities: { input: ['text', 'image'], output: ['image'] } });

    expect(reconcileGenerationForEndpoints(
      { modalities: { input: ['text'], output: ['text'] } },
      { openaiImagesGenerations: {} },
    )).toBeUndefined();
    expect(reconcileGenerationForEndpoints(
      { modalities: { input: ['text'], output: ['text'] }, reasoning: { adaptive: true } },
      { openaiChatCompletions: {}, openaiImagesGenerations: {} },
    )).toEqual({ reasoning: { adaptive: true } });
  });
});
