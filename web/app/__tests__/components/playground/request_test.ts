import { describe, expect, it } from 'vitest';

import {
  generationOptions,
  parseCustomJson,
  playgroundApis,
  playgroundApisFor,
  supportsImageInput,
} from '../../../src/components/playground/request';
import { catalogModel } from '../../api/model-fixture';

describe('custom JSON', () => {
  it('rejects invalid, non-object and reserved fields', () => {
    expect(parseCustomJson('openaiResponses', '{').error).toBe('invalid');
    expect(parseCustomJson('anthropicMessages', '[]').error).toBe('object');
    expect(parseCustomJson('openaiChatCompletions', '{"stream":false}')).toMatchObject({ error: 'reserved', fields: ['stream'] });
  });
});

describe('generation and capabilities', () => {
  it('names reasoning effort the way each protocol names it on the wire', () => {
    expect(generationOptions('openaiResponses', 'high')).toEqual({ reasoning: { effort: 'high' } });
    expect(generationOptions('openaiChatCompletions', 'high')).toEqual({ reasoning_effort: 'high' });
    expect(generationOptions('anthropicMessages', 'max', 100))
      .toEqual({ max_tokens: 100, thinking: { type: 'enabled' }, output_config: { effort: 'max' } });
  });

  it('offers playground APIs only for text-chat generation models and reads image input from generation metadata', () => {
    const textChat = catalogModel('gpt-5');
    const multimodalChat = catalogModel('gemini-image-chat', {
      endpoints: { geminiGenerateContent: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    });
    const textOnlyInput = catalogModel('text-only', {
      generation: { modalities: { input: ['text'], output: ['text'] } },
    });
    const imageOnlyOutput = catalogModel('image-only-output', {
      endpoints: { geminiGenerateContent: {} },
      generation: { modalities: { input: ['text'], output: ['image'] } },
    });
    const imageEndpointOnly = catalogModel('gpt-image-1', {
      endpoints: { openaiImagesGenerations: {} },
    });
    const completionsOnly = catalogModel('legacy-completions', {
      endpoints: { openaiCompletions: {} },
    });
    const embedding = catalogModel('embed-1', {
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    });

    expect(playgroundApisFor(textChat)).toEqual(playgroundApis);
    expect(playgroundApisFor(multimodalChat)).toEqual(playgroundApis);
    expect(playgroundApisFor(imageOnlyOutput)).toEqual([]);
    expect(playgroundApisFor(imageEndpointOnly)).toEqual([]);
    expect(playgroundApisFor(completionsOnly)).toEqual([]);
    expect(playgroundApisFor(embedding)).toEqual([]);

    expect(supportsImageInput(multimodalChat)).toBe(true);
    expect(supportsImageInput(textOnlyInput)).toBe(false);
  });
});
