import { describe, expect, it } from 'vitest';

import {
  canonicalImageRequestFromOpenAIImagesEdits,
  canonicalImageRequestFromOpenAIImagesGenerations,
  canonicalImageResponseFromOpenAIImages,
  openAIImagesCompletedItemFromCanonicalImage,
  openAIImagesEditsRequestFromCanonicalImage,
  openAIImagesGenerationsPayloadFromCanonicalImage,
  openAIImagesResultFromCanonicalImage,
  translateGeminiGenerateContentErrorToOpenAIImages,
} from '../../../src/images/index.ts';

describe('translate/images protocols/openai-images', () => {
  it('normalizes JSON generations and multipart string edit parameters with separate prompt, stream, and echo', () => {
    const gen = canonicalImageRequestFromOpenAIImagesGenerations({
      prompt: 'A brass compass on linen',
      n: 1,
      size: '1536x1024',
      background: 'transparent',
      output_format: 'jpeg',
      output_compression: 85,
      quality: 'high',
      stream: true,
    });
    expect(gen).toEqual({
      ok: true,
      value: {
        request: {
          operation: 'generate',
          n: 1,
          size: { raw: '1536x1024', width: 1536, height: 1024 },
          background: 'transparent',
          outputFormat: 'jpeg',
          outputCompression: 85,
        },
        prompt: 'A brass compass on linen',
        stream: true,
        echo: {
          background: 'transparent',
          outputFormat: 'jpeg',
          size: '1536x1024',
          quality: 'high',
        },
      },
    });

    const edit = canonicalImageRequestFromOpenAIImagesEdits({
      images: [{ type: 'inline', reference: { image_url: 'data:image/png;base64,AQID' } }],
      mask: { type: 'inline', reference: { image_url: 'data:image/png;base64,AQID' } },
      parameters: {
        prompt: 'Turn red into yellow',
        n: '1',
        stream: 'true',
        output_format: 'webp',
        output_compression: '75',
        background: 'opaque',
      },
    });
    expect(edit.ok).toBe(true);
    if (edit.ok) {
      expect(edit.value).toMatchObject({
        prompt: 'Turn red into yellow',
        stream: true,
        request: {
          operation: 'edit',
          hasMask: true,
          n: 1,
          outputFormat: 'webp',
          outputCompression: 75,
          background: 'opaque',
        },
      });
    }

    expect(canonicalImageRequestFromOpenAIImagesGenerations({ prompt: '   ' }).ok).toBe(false);
    expect(canonicalImageRequestFromOpenAIImagesEdits({ images: [], parameters: { prompt: 'hi' } }).ok).toBe(false);
  });

  it('encodes CanonicalImageRequest to OpenAI Images generations/edits payloads and drops PNG compression', () => {
    expect(openAIImagesGenerationsPayloadFromCanonicalImage({
      operation: 'generate',
      n: 2,
      aspectRatio: { label: '16:9', width: 16, height: 9 },
      background: 'opaque',
      outputFormat: 'png',
      outputCompression: 80,
    }, 'A teapot')).toEqual({
      prompt: 'A teapot',
      n: 2,
      size: '1536x1024',
      background: 'opaque',
      output_format: 'png',
    });

    const editReq = openAIImagesEditsRequestFromCanonicalImage({
      operation: 'edit',
      n: 1,
      aspectRatio: { label: '9:16', width: 9, height: 16 },
      outputFormat: 'webp',
      outputCompression: 80,
    }, 'Edit', [{ name: 'image_0.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) }]);
    expect(editReq.parameters).toEqual({
      prompt: 'Edit',
      n: 1,
      size: '1024x1536',
      output_format: 'webp',
      output_compression: 80,
    });
  });

  it('round-trips OpenAI Images results and emits completed SSE stream items with echo metadata', () => {
    const canonical = canonicalImageResponseFromOpenAIImages({
      created: 1_700_000_000,
      output_format: 'jpeg',
      background: 'opaque',
      size: '1536x1024',
      data: [{ b64_json: 'QUJD' }],
      usage: {
        input_tokens: 15,
        output_tokens: 747,
        total_tokens: 762,
        input_tokens_details: { text_tokens: 5, image_tokens: 10 },
        output_tokens_details: { text_tokens: 0, image_tokens: 747 },
      },
    });
    expect(canonical.ok).toBe(true);
    if (!canonical.ok) return;

    const echo = { background: 'opaque' as const, size: '1536x1024', quality: 'high' };
    expect(openAIImagesResultFromCanonicalImage(canonical.value, echo, 1_700_000_000)).toEqual({
      created: 1_700_000_000,
      data: [{ b64_json: 'QUJD' }],
      background: 'opaque',
      output_format: 'jpeg',
      size: '1536x1024',
      quality: 'high',
      usage: {
        input_tokens: 15,
        output_tokens: 747,
        total_tokens: 762,
        input_tokens_details: { text_tokens: 5, image_tokens: 10 },
        output_tokens_details: { text_tokens: 0, image_tokens: 747 },
      },
    });

    const completed = openAIImagesCompletedItemFromCanonicalImage('edit', canonical.value, echo, 1_700_000_000);
    expect(completed.event).toMatchObject({
      type: 'image_edit.completed',
      b64_json: 'QUJD',
      created_at: 1_700_000_000,
      output_format: 'jpeg',
      background: 'opaque',
      size: '1536x1024',
      quality: 'high',
    });
    expect(completed.frame.event).toBe('image_edit.completed');

    expect(canonicalImageResponseFromOpenAIImages({ created: 1_700_000_000, data: [] }).ok).toBe(false);
  });

  it('translates Gemini RPC error envelopes (including streaming array form) to OpenAI error bodies', () => {
    const translated = translateGeminiGenerateContentErrorToOpenAIImages(429, [{
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
    }]);
    expect(translated).toMatchObject({
      status: 429,
      body: {
        error: {
          message: 'Quota exceeded',
          type: 'rate_limit_error',
        },
      },
    });
  });
});
