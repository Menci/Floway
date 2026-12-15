import { describe, expect, it } from 'vitest';

import {
  buildGeminiPayloadFromOpenAIImagesEdits,
  mapOpenAIImageSizeToAspectRatio,
  openAIImagesCompletedItemFromResult,
  openAIImagesResultFromGeminiResponse,
  openAIImagesUsageFromGeminiUsage,
  translateOpenAIImagesGenerationsToGemini,
  validateOpenAIImagesEditsForGemini,
} from '../../src/images/index.ts';

describe('translate/images openai-to-gemini', () => {
  it('maps OpenAI WxH sizes to the closest Gemini aspect ratio and omits auto', () => {
    expect(mapOpenAIImageSizeToAspectRatio('auto')).toEqual({ ok: true, value: undefined });
    expect(mapOpenAIImageSizeToAspectRatio('1024x1024')).toEqual({ ok: true, value: '1:1' });
    expect(mapOpenAIImageSizeToAspectRatio('1536x1024')).toEqual({ ok: true, value: '3:2' });
    expect(mapOpenAIImageSizeToAspectRatio('1024x1536')).toEqual({ ok: true, value: '2:3' });
    expect(mapOpenAIImageSizeToAspectRatio('1792x1024')).toEqual({ ok: true, value: '16:9' });
    expect(mapOpenAIImageSizeToAspectRatio('1024x1792')).toEqual({ ok: true, value: '9:16' });
    expect(mapOpenAIImageSizeToAspectRatio('wide').ok).toBe(false);
  });

  it('translates generations payload with background and output_format passthrough and omits imageSize', () => {
    const translated = translateOpenAIImagesGenerationsToGemini({
      prompt: 'A brass compass on linen',
      n: 1,
      size: '1536x1024',
      background: 'transparent',
      output_format: 'jpeg',
      output_compression: 85,
      quality: 'high',
      stream: true,
    });
    expect(translated).toEqual({
      ok: true,
      value: {
        payload: {
          contents: [{ role: 'user', parts: [{ text: 'A brass compass on linen' }] }],
          generationConfig: {
            responseModalities: ['IMAGE'],
            imageConfig: {
              aspectRatio: '3:2',
              background: 'TRANSPARENT',
              imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 85 },
            },
          },
        },
        stream: true,
        echoMetadata: {
          background: 'transparent',
          outputFormat: 'jpeg',
          size: '1536x1024',
          quality: 'high',
        },
      },
    });
  });

  it('rejects n > 1, response_format url, empty prompt, and edit masks with 400 errors', () => {
    expect(translateOpenAIImagesGenerationsToGemini({ prompt: 'a cat', n: 2 }).ok).toBe(false);
    expect(translateOpenAIImagesGenerationsToGemini({ prompt: 'a cat', response_format: 'url' }).ok).toBe(false);
    expect(translateOpenAIImagesGenerationsToGemini({ prompt: '   ' }).ok).toBe(false);

    const maskedEdit = validateOpenAIImagesEditsForGemini({
      images: [{ type: 'inline', reference: { image_url: 'data:image/png;base64,AQID' } }],
      mask: { type: 'inline', reference: { image_url: 'data:image/png;base64,AQID' } },
      parameters: { prompt: 'replace sky' },
    });
    expect(maskedEdit.ok).toBe(false);

    const emptyImagesEdit = validateOpenAIImagesEditsForGemini({
      images: [],
      parameters: { prompt: 'replace sky' },
    });
    expect(emptyImagesEdit.ok).toBe(false);
  });

  it('parses multipart string parameters for edits and builds inlineData + text parts', () => {
    const validated = validateOpenAIImagesEditsForGemini({
      images: [{ type: 'inline', reference: { image_url: 'data:image/png;base64,AQID' } }],
      parameters: {
        prompt: 'Turn red into yellow',
        n: '1',
        stream: 'true',
        output_format: 'webp',
        output_compression: '75',
        background: 'opaque',
      },
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const built = buildGeminiPayloadFromOpenAIImagesEdits(validated.value, [
      { mimeType: 'image/png', data: 'AQID' },
    ]);
    expect(built.stream).toBe(true);
    expect(built.payload).toEqual({
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: 'AQID' } },
          { text: 'Turn red into yellow' },
        ],
      }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: {
          background: 'OPAQUE',
          imageOutputOptions: { mimeType: 'image/webp', compressionQuality: 75 },
        },
      },
    });
  });

  it('translates Gemini image response, modality usage split, SSE completed item, and fails on text-only refusal', () => {
    const translated = openAIImagesResultFromGeminiResponse({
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
    }, { size: '1024x1024', quality: 'high' }, 1_700_000_000);

    expect(translated).toEqual({
      ok: true,
      value: {
        created: 1_700_000_000,
        data: [{ b64_json: 'QUJD' }],
        output_format: 'jpeg',
        size: '1024x1024',
        quality: 'high',
        usage: {
          input_tokens: 1131,
          output_tokens: 797,
          total_tokens: 1928,
          input_tokens_details: { text_tokens: 11, image_tokens: 1120 },
          output_tokens_details: { text_tokens: 50, image_tokens: 747 },
        },
      },
    });

    if (translated.ok) {
      const completed = openAIImagesCompletedItemFromResult('edit', translated.value);
      expect(completed.ok).toBe(true);
      if (completed.ok) {
        expect(completed.value.event).toMatchObject({
          type: 'image_edit.completed',
          b64_json: 'QUJD',
          created_at: 1_700_000_000,
          output_format: 'jpeg',
        });
        expect(completed.value.frame.event).toBe('image_edit.completed');
      }
    }

    const refusal = openAIImagesResultFromGeminiResponse({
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

    expect(openAIImagesUsageFromGeminiUsage(undefined)).toBeUndefined();
  });
});
