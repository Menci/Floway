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
    expect(generationOptions('anthropicMessages', 'none', 100))
      .toEqual({ max_tokens: 100, thinking: { type: 'disabled' } });
    expect(generationOptions('geminiGenerateContent', 'none'))
      .toEqual({ generationConfig: { thinkingConfig: { thinkingBudget: 0 } } });
  });

  it('offers playground APIs only for text-chat generation models and reads image input from generation metadata', () => {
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

    expect(playgroundApisFor(multimodalChat)).toEqual(playgroundApis);
    expect(playgroundApisFor(imageOnlyOutput)).toEqual([]);

    expect(supportsImageInput(multimodalChat)).toBe(true);
    expect(supportsImageInput(textOnlyInput)).toBe(false);
  });
});
