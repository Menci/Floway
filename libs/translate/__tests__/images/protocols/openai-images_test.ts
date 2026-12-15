import { describe, expect, it } from 'vitest';

import {
  canonicalImageRequestFromOpenAIImagesEdits,
  canonicalImageRequestFromOpenAIImagesGenerations,
  canonicalImageResponseFromOpenAIImages,
  openAIImagesCompletedItemFromCanonical,
  openAIImagesEditsRequestFromCanonical,
  openAIImagesGenerationsPayloadFromCanonical,
  openAIImagesResultFromCanonical,
} from '../../../src/images/index.ts';

describe('translate/images protocols/openai-images', () => {
  it('normalizes JSON generations and multipart string edit parameters into CanonicalImageRequest', () => {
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
        operation: 'generate',
        promptSegments: ['A brass compass on linen'],
        inputImages: [],
        n: 1,
        size: '1536x1024',
        background: 'transparent',
        outputFormat: 'jpeg',
        outputCompression: 85,
        quality: 'high',
        stream: true,
        echoMetadata: {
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
        operation: 'edit',
        hasMask: true,
        n: 1,
        stream: true,
        outputFormat: 'webp',
        outputCompression: 75,
        background: 'opaque',
      });
    }

    expect(canonicalImageRequestFromOpenAIImagesGenerations({ prompt: '   ' }).ok).toBe(false);
    expect(canonicalImageRequestFromOpenAIImagesEdits({ images: [], parameters: { prompt: 'hi' } }).ok).toBe(false);
  });

  it('encodes CanonicalImageRequest to OpenAI Images generations/edits payloads and drops PNG compression', () => {
    const genPayload = openAIImagesGenerationsPayloadFromCanonical({
      operation: 'generate',
      promptSegments: ['A teapot'],
      inputImages: [],
      n: 2,
      aspectRatio: '16:9',
      background: 'opaque',
      outputFormat: 'png',
      outputCompression: 80,
      stream: false,
      echoMetadata: {},
    }, 'A teapot');
    expect(genPayload).toEqual({
      ok: true,
      value: {
        prompt: 'A teapot',
        n: 2,
        size: '1536x1024',
        background: 'opaque',
        output_format: 'png',
      },
    });

    const editReq = openAIImagesEditsRequestFromCanonical({
      operation: 'edit',
      promptSegments: ['Edit'],
      inputImages: [],
      n: 1,
      aspectRatio: '9:16',
      outputFormat: 'webp',
      outputCompression: 80,
      stream: false,
      echoMetadata: {},
    }, 'Edit', [{ name: 'image_0.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) }]);
    expect(editReq.ok).toBe(true);
    if (editReq.ok) {
      expect(editReq.value.parameters).toEqual({
        prompt: 'Edit',
        n: 1,
        size: '1024x1536',
        output_format: 'webp',
        output_compression: 80,
      });
    }
  });

  it('round-trips OpenAI Images results and emits completed SSE stream items through CanonicalImageResponse', () => {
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

    const scalar = openAIImagesResultFromCanonical(canonical.value);
    expect(scalar).toEqual({
      ok: true,
      value: {
        created: 1_700_000_000,
        data: [{ b64_json: 'QUJD' }],
        background: 'opaque',
        output_format: 'jpeg',
        size: '1536x1024',
        usage: {
          input_tokens: 15,
          output_tokens: 747,
          total_tokens: 762,
          input_tokens_details: { text_tokens: 5, image_tokens: 10 },
          output_tokens_details: { text_tokens: 0, image_tokens: 747 },
        },
      },
    });

    const completed = openAIImagesCompletedItemFromCanonical('edit', canonical.value);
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

    expect(canonicalImageResponseFromOpenAIImages({ created: 1_700_000_000, data: [] }).ok).toBe(false);
  });
});
