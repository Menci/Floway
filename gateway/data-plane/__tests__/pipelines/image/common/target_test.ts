import { describe, expect, it } from 'vitest';

import {
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
} from '../../../../src/pipelines/image/common/index.ts';
import { makeTestUpstreamModel } from '../../common/test-fixtures.ts';

describe('pipelines/image/common/target', () => {
  it('enforces native-permissive and cross-protocol-strict image output selection', () => {
    const openaiPicker = imageTargetPicker('openaiImagesGenerations', IMAGE_GENERATION_TARGET_PREFERENCE);
    const geminiPicker = imageTargetPicker('geminiGenerateContent', IMAGE_GENERATION_TARGET_PREFERENCE);

    const geminiWithoutOutputModality = makeTestUpstreamModel({
      id: 'gemini-untagged',
      kind: 'generation',
      endpoints: { geminiGenerateContent: {} },
    });
    const geminiWithImageOutput = makeTestUpstreamModel({
      id: 'gemini-3.1-flash-image',
      kind: 'generation',
      generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
      endpoints: { geminiGenerateContent: {} },
    });
    const geminiImageOnly = makeTestUpstreamModel({
      id: 'nano-banana-3',
      kind: 'generation',
      generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
      endpoints: { geminiGenerateContent: {} },
    });
    const gptImage = makeTestUpstreamModel({
      id: 'gpt-image-2',
      kind: 'generation',
      endpoints: { openaiImagesGenerations: {} },
    });

    // Native Gemini stays permissive even without output modality metadata;
    // cross-protocol OpenAI Images requires explicit image output capability.
    expect(geminiPicker.canServe(geminiWithoutOutputModality)).toBe(true);
    expect(geminiPicker.pick(geminiWithoutOutputModality)).toBe('geminiGenerateContent');
    expect(openaiPicker.canServe(geminiWithoutOutputModality)).toBe(false);

    expect(openaiPicker.canServe(geminiWithImageOutput)).toBe(true);
    expect(openaiPicker.pick(geminiWithImageOutput)).toBe('geminiGenerateContent');

    expect(openaiPicker.canServe(geminiImageOnly)).toBe(true);
    expect(openaiPicker.pick(geminiImageOnly)).toBe('geminiGenerateContent');
    expect(geminiPicker.canServe(geminiImageOnly)).toBe(true);
    expect(geminiPicker.pick(geminiImageOnly)).toBe('geminiGenerateContent');

    expect(openaiPicker.pick(gptImage)).toBe('openaiImagesGenerations');
    expect(geminiPicker.pick(gptImage)).toBe('openaiImagesGenerations');
  });
});
