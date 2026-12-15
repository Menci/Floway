import { describe, expect, it } from 'vitest';

import {
  buildOpenAIImagesEditsFromExtracted,
  buildOpenAIImagesGenerationsFromExtracted,
  extractGeminiImageRequest,
  geminiResponseFromOpenAIImagesResult,
  geminiUsageFromOpenAIImagesUsage,
  hasGeminiInlineInputImages,
  wantsGeminiImageOutput,
} from '../../src/images/index.ts';

describe('translate/images gemini-to-openai', () => {
  it('detects IMAGE output modality case-insensitively and inline input images excluding thoughts', () => {
    expect(wantsGeminiImageOutput({ contents: [], generationConfig: { responseModalities: ['image'] } })).toBe(true);
    expect(wantsGeminiImageOutput({ contents: [], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } })).toBe(true);
    expect(wantsGeminiImageOutput({ contents: [], generationConfig: { responseModalities: ['TEXT'] } })).toBe(false);

    expect(hasGeminiInlineInputImages({
      contents: [{
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' }, thought: true }],
      }],
    })).toBe(false);
    expect(hasGeminiInlineInputImages({
      contents: [{
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png; charset=binary', data: 'AQID' } }],
      }],
    })).toBe(true);
  });

  it('extracts system/user text, inline images, size, background, and imageOutputOptions', () => {
    const extracted = extractGeminiImageRequest({
      systemInstruction: { parts: [{ text: 'Studio lighting.' }, { text: 'internal', thought: true }] },
      contents: [{
        role: 'user',
        parts: [
          { text: 'Draw a ceramic teapot.' },
          { inlineData: { mimeType: 'image/png', data: 'AQID' } },
        ],
      }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        candidateCount: 2,
        imageConfig: {
          aspectRatio: 'ASPECT_RATIO_SIXTEEN_BY_NINE',
          imageSize: '512px',
          background: 'TRANSPARENT',
          imageOutputOptions: { mimeType: 'image/webp', compressionQuality: 80 },
        },
      },
    });
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;

    expect(extracted.value).toEqual({
      textSegments: ['Studio lighting.', 'Draw a ceramic teapot.'],
      inputImages: [{ mimeType: 'image/png', data: 'AQID' }],
      n: 2,
      size: '1536x1024',
      background: 'transparent',
      outputFormat: 'webp',
      outputCompression: 80,
    });

    expect(buildOpenAIImagesGenerationsFromExtracted(extracted.value, 'Studio lighting.\n\nDraw a ceramic teapot.')).toEqual({
      prompt: 'Studio lighting.\n\nDraw a ceramic teapot.',
      n: 2,
      size: '1536x1024',
      background: 'transparent',
      output_format: 'webp',
      output_compression: 80,
    });

    const editReq = buildOpenAIImagesEditsFromExtracted(extracted.value, 'Edit', [{
      name: 'image_0.png',
      mediaType: 'image/png',
      bytes: new Uint8Array([1, 2, 3]),
    }]);
    expect(editReq.images).toHaveLength(1);
    expect(editReq.parameters).toEqual({
      prompt: 'Edit',
      n: 2,
      size: '1536x1024',
      background: 'transparent',
      output_format: 'webp',
      output_compression: 80,
    });
  });

  it('rejects tools, unsupported parts, invalid sizes, non-image inlineData, and bad compressionQuality', () => {
    expect(extractGeminiImageRequest({
      tools: [{ googleSearch: {} }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    }).ok).toBe(false);

    expect(extractGeminiImageRequest({
      contents: [{ role: 'user', parts: [{ functionCall: { name: 'foo', args: {} } }] }],
    }).ok).toBe(false);

    expect(extractGeminiImageRequest({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AQID' } }] }],
    }).ok).toBe(false);

    expect(extractGeminiImageRequest({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageSize: '99K' } },
    }).ok).toBe(false);

    expect(extractGeminiImageRequest({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 101 } } },
    }).ok).toBe(false);
  });

  it('translates OpenAI Images results without fabricating responseId and fails when no inline image exists', () => {
    const okResult = geminiResponseFromOpenAIImagesResult({
      created: 1_700_000_000,
      output_format: 'jpeg',
      data: [{ b64_json: 'QUJD' }],
      usage: {
        input_tokens: 15,
        output_tokens: 747,
        total_tokens: 762,
        input_tokens_details: { text_tokens: 5, image_tokens: 10 },
        output_tokens_details: { text_tokens: 0, image_tokens: 747 },
      },
    }, 'gpt-image-1');

    expect(okResult).toEqual({
      ok: true,
      value: {
        modelVersion: 'gpt-image-1',
        candidates: [{
          index: 0,
          content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } }] },
          finishReason: 'STOP',
        }],
        usageMetadata: {
          promptTokenCount: 15,
          candidatesTokenCount: 747,
          totalTokenCount: 762,
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 5 },
            { modality: 'IMAGE', tokenCount: 10 },
          ],
          candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 747 }],
        },
      },
    });
    if (okResult.ok) {
      expect('responseId' in okResult.value).toBe(false);
    }

    expect(geminiResponseFromOpenAIImagesResult({ created: 1_700_000_000, data: [] }, 'gpt-image-1').ok).toBe(false);
    expect(geminiUsageFromOpenAIImagesUsage(undefined)).toBeUndefined();
  });
});
