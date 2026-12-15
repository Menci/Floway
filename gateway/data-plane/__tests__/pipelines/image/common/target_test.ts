import { describe, expect, it } from 'vitest';

import {
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
  preferNativeImageTarget,
} from '../../../../src/pipelines/image/common/index.ts';
import { makeTestUpstreamModel } from '../../common/test-fixtures.ts';

describe('pipelines/image/common/target', () => {
  it('enforces native-permissive and cross-protocol-strict image output selection', () => {
    const openaiPicker = imageTargetPicker(
      preferNativeImageTarget('openaiImagesGenerations', IMAGE_GENERATION_TARGET_PREFERENCE),
      { nativeTarget: 'openaiImagesGenerations' },
    );
    const geminiPicker = imageTargetPicker(
      preferNativeImageTarget('geminiGenerateContent', IMAGE_GENERATION_TARGET_PREFERENCE),
      { nativeTarget: 'geminiGenerateContent' },
    );

    const geminiWithoutOutputModality = makeTestUpstreamModel({
      id: 'gemini-untagged',
      kind: 'chat',
      endpoints: { geminiGenerateContent: {} },
    });
    const geminiWithImageOutput = makeTestUpstreamModel({
      id: 'gemini-3.1-flash-image',
      kind: 'chat',
      chat: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
      endpoints: { geminiGenerateContent: {} },
    });
    const gptImage = makeTestUpstreamModel({
      id: 'gpt-image-2',
      kind: 'image',
      endpoints: { openaiImagesGenerations: {} },
    });

    // Native Gemini stays permissive even without output modality metadata;
    // cross-protocol OpenAI Images requires explicit image output capability.
    expect(geminiPicker.canServe(geminiWithoutOutputModality)).toBe(true);
    expect(geminiPicker.pick(geminiWithoutOutputModality)).toBe('geminiGenerateContent');
    expect(openaiPicker.canServe(geminiWithoutOutputModality)).toBe(false);

    expect(openaiPicker.canServe(geminiWithImageOutput)).toBe(true);
    expect(openaiPicker.pick(geminiWithImageOutput)).toBe('geminiGenerateContent');

    expect(openaiPicker.pick(gptImage)).toBe('openaiImagesGenerations');
    expect(geminiPicker.pick(gptImage)).toBe('openaiImagesGenerations');
  });
});
