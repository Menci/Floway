import { describe, expect, it } from 'vitest';

import {
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
} from '../../src/gemini-generate-content/index.ts';

describe('protocols/gemini-generate-content modality predicates', () => {
  it('detects IMAGE output modality case-insensitively and inline input images excluding thoughts', () => {
    expect(geminiGenerateContentWantsImageOutput({ contents: [], generationConfig: { responseModalities: ['image'] } })).toBe(true);
    expect(geminiGenerateContentWantsImageOutput({ contents: [], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } })).toBe(true);
    expect(geminiGenerateContentWantsImageOutput({ contents: [], generationConfig: { responseModalities: ['TEXT'] } })).toBe(false);

    expect(hasGeminiGenerateContentInlineInputImages({
      contents: [{
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' }, thought: true }],
      }],
    })).toBe(false);
    expect(hasGeminiGenerateContentInlineInputImages({
      contents: [{
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png; charset=binary', data: 'AQID' } }],
      }],
    })).toBe(true);
  });
});
