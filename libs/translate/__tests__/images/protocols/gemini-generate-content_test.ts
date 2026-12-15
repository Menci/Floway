import { describe, expect, it } from 'vitest';

import {
  canonicalImageRequestFromGeminiGenerateContent,
  canonicalImageResponseFromGeminiGenerateContent,
  geminiGenerateContentImageRequestIncompatibility,
  geminiGenerateContentPayloadFromCanonicalImage,
  geminiGenerateContentResultFromCanonicalImage,
  translateOpenAIImagesErrorToGeminiGenerateContent,
} from '../../../src/images/index.ts';

describe('translate/images protocols/gemini-generate-content', () => {
  it('normalizes Gemini GenerateContent image requests and rejects unsupported or malformed parts cleanly', () => {
    const parsed = canonicalImageRequestFromGeminiGenerateContent({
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
          imageOutputOptions: { mimeType: 'image/webp; charset=binary', compressionQuality: 80 },
        },
      },
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        request: {
          operation: 'edit',
          n: 2,
          aspectRatio: { label: '16:9', width: 16, height: 9 },
          background: 'transparent',
          outputFormat: 'webp',
          outputCompression: 80,
        },
        promptSegments: ['Studio lighting.', 'Draw a ceramic teapot.'],
        inputImages: [{ mimeType: 'image/png', data: 'AQID' }],
      },
    });

    expect(canonicalImageRequestFromGeminiGenerateContent({
      tools: [{ googleSearch: {} }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGeminiGenerateContent({
      contents: [{ role: 'user', parts: [{ functionCall: { name: 'foo', args: {} } }] }],
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGeminiGenerateContent({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AQID' } }] }],
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGeminiGenerateContent({
      contents: [{ role: 'user', parts: [{ text: 'hi', inlineData: { mimeType: 'image/png', data: 'AQID' } } as never] }],
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGeminiGenerateContent({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageSize: '99K' } },
    }).ok).toBe(false);
    expect(canonicalImageRequestFromGeminiGenerateContent({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 101 } } },
    }).ok).toBe(false);
  });

  it('validates target incompatibilities and encodes CanonicalImageRequest to Gemini payload', () => {
    const encoded = geminiGenerateContentPayloadFromCanonicalImage(
      {
        operation: 'edit',
        n: 1,
        size: { raw: '1536x1024', width: 1536, height: 1024 },
        background: 'transparent',
        outputFormat: 'jpeg',
        outputCompression: 85,
      },
      'Make sky violet',
      [{ mimeType: 'image/png', data: 'AQID' }],
    );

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

    expect(geminiGenerateContentImageRequestIncompatibility({ operation: 'generate', n: 1 })).toBeNull();
    expect(geminiGenerateContentImageRequestIncompatibility({ operation: 'edit', n: 1, hasMask: true })).toContain('mask');
    expect(geminiGenerateContentImageRequestIncompatibility({ operation: 'generate', n: 2 })).toContain('n = 1');
    expect(geminiGenerateContentImageRequestIncompatibility({ operation: 'generate', n: 1, responseFormat: 'url' })).toContain('url');

    expect(geminiGenerateContentPayloadFromCanonicalImage({ operation: 'generate', n: 2 }, 'hi', []).ok).toBe(false);
  });

  it('round-trips Gemini responses through CanonicalImageResponse without fabricating responseId and fails on refusal', () => {
    const canonical = canonicalImageResponseFromGeminiGenerateContent({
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
    });

    expect(canonical).toEqual({
      ok: true,
      value: {
        images: [{ mimeType: 'image/jpeg', b64Json: 'QUJD' }],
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
      const gemini = geminiGenerateContentResultFromCanonicalImage(canonical.value, 'gemini-3.1-flash-image');
      expect('responseId' in gemini).toBe(false);
      expect(gemini.candidates?.[0]?.content?.parts?.[0]?.inlineData).toEqual({
        mimeType: 'image/jpeg',
        data: 'QUJD',
      });
    }

    const refusal = canonicalImageResponseFromGeminiGenerateContent({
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

  it('translates OpenAI Images error envelopes to Gemini RPC error responses', () => {
    const translated = translateOpenAIImagesErrorToGeminiGenerateContent(400, {
      error: { message: 'Safety policy rejected prompt', type: 'invalid_request_error', code: 'moderation_blocked' },
    });
    expect(translated).toMatchObject({
      status: 400,
      body: {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Safety policy rejected prompt',
        },
      },
    });
  });
});
