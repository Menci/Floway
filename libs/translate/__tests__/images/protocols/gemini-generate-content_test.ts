import { describe, expect, it } from 'vitest';

import {
  canonicalImageRequestFromGemini,
  canonicalImageResponseFromGemini,
  geminiPayloadFromCanonicalImageRequest,
  geminiResponseFromCanonicalImageResponse,
  hasGeminiInlineInputImages,
  wantsGeminiImageOutput,
} from '../../../src/images/index.ts';

describe('translate/images protocols/gemini-generate-content', () => {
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

  it('normalizes Gemini GenerateContent image requests into CanonicalImageRequest and rejects unsupported features', () => {
    const parsed = canonicalImageRequestFromGemini({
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
    expect(parsed).toEqual({
      ok: true,
      value: {
        operation: 'edit',
        promptSegments: ['Studio lighting.', 'Draw a ceramic teapot.'],
        inputImages: [{ mimeType: 'image/png', data: 'AQID' }],
        n: 2,
        aspectRatio: '16:9',
        background: 'transparent',
        outputFormat: 'webp',
        outputCompression: 80,
        stream: false,
        echoMetadata: {
          background: 'transparent',
          outputFormat: 'webp',
        },
      },
    });

    expect(canonicalImageRequestFromGemini({
      tools: [{ googleSearch: {} }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGemini({
      contents: [{ role: 'user', parts: [{ functionCall: { name: 'foo', args: {} } }] }],
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGemini({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AQID' } }] }],
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGemini({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageSize: '99K' } },
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGemini({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 101 } } },
    }).ok).toBe(false);
  });

  it('encodes CanonicalImageRequest to Gemini payload and rejects masks, n > 1, and url response format', () => {
    const encoded = geminiPayloadFromCanonicalImageRequest({
      operation: 'edit',
      promptSegments: ['Make sky violet'],
      inputImages: [{ mimeType: 'image/png', data: 'AQID' }],
      n: 1,
      size: '1536x1024',
      background: 'transparent',
      outputFormat: 'jpeg',
      outputCompression: 85,
      stream: false,
      echoMetadata: {},
    }, 'Make sky violet');

    expect(encoded).toEqual({
      ok: true,
      value: {
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'image/png', data: 'AQID' } },
            { text: 'Make sky violet' },
          ],
        }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: {
            aspectRatio: '3:2',
            background: 'TRANSPARENT',
            imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 85 },
          },
        },
      },
    });

    const base = {
      operation: 'generate' as const,
      promptSegments: ['hi'],
      inputImages: [],
      n: 1,
      stream: false,
      echoMetadata: {},
    };
    expect(geminiPayloadFromCanonicalImageRequest({ ...base, hasMask: true }, 'hi').ok).toBe(false);
    expect(geminiPayloadFromCanonicalImageRequest({ ...base, n: 2 }, 'hi').ok).toBe(false);
    expect(geminiPayloadFromCanonicalImageRequest({ ...base, responseFormat: 'url' }, 'hi').ok).toBe(false);
  });

  it('round-trips Gemini responses through CanonicalImageResponse without fabricating responseId and fails on refusal', () => {
    const canonical = canonicalImageResponseFromGemini({
      candidates: [{
        index: 0,
        content: {
          role: 'model',
          parts: [
            { text: 'internal thoughts', thought: true },
            { inlineData: { mimeType: 'image/jpeg', data: 'QUJD' }, thoughtSignature: 'sig_1' },
          ],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: 1131,
        candidatesTokenCount: 747,
        thoughtsTokenCount: 50,
        totalTokenCount: 1928,
        promptTokensDetails: [
          { modality: 'TEXT', tokenCount: 11 },
          { modality: 'IMAGE', tokenCount: 1120 },
        ],
        candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 747 }],
      },
    }, { size: '1024x1024' }, 1_700_000_000);

    expect(canonical).toEqual({
      ok: true,
      value: {
        created: 1_700_000_000,
        images: [{ mimeType: 'image/jpeg', b64Json: 'QUJD' }],
        outputFormat: 'jpeg',
        size: '1024x1024',
        usage: {
          inputTokens: 1131,
          outputTokens: 797,
          totalTokens: 1928,
          inputTextTokens: 11,
          inputImageTokens: 1120,
          outputTextTokens: 50,
          outputImageTokens: 747,
        },
      },
    });

    if (canonical.ok) {
      const gemini = geminiResponseFromCanonicalImageResponse(canonical.value, 'gemini-3.1-flash-image');
      expect(gemini.ok).toBe(true);
      if (gemini.ok) {
        expect('responseId' in gemini.value).toBe(false);
        expect(gemini.value.candidates?.[0]?.content?.parts?.[0]?.inlineData).toEqual({
          mimeType: 'image/jpeg',
          data: 'QUJD',
        });
      }
    }

    const refusal = canonicalImageResponseFromGemini({
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ text: 'I cannot generate that image.' }] },
        finishReason: 'SAFETY',
      }],
    });
    expect(refusal.ok).toBe(false);
    if (!refusal.ok) {
      expect(refusal.message).toContain('SAFETY');
      expect(refusal.message).toContain('I cannot generate that image.');
    }
  });
});
