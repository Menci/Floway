import { describe, expect, it } from 'vitest';

import {
  openAIImagesResultToProtocolFrames,
  parseOpenAIImagesEditsForGeminiGenerateContent,
  routeCanonicalImageViaOpenAIImagesEdits,
  routeCanonicalImageViaOpenAIImagesGenerations,
  routeOpenAIImagesEditsViaGeminiGenerateContent,
  routeOpenAIImagesGenerationsViaGeminiGenerateContent,
} from '../../../src/images/index.ts';
import {
  doneFrame,
  eventFrame,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIImagesStreamEvent } from '@floway-dev/protocols/openai-images';

const collectFrames = async <T>(
  frames: AsyncIterable<ProtocolFrame<T>>,
): Promise<ProtocolFrame<T>[]> => {
  const out: ProtocolFrame<T>[] = [];
  for await (const frame of frames) out.push(frame);
  return out;
};

const streamOf = async function* <T>(
  frames: readonly ProtocolFrame<T>[],
): AsyncGenerator<ProtocolFrame<T>> {
  for (const frame of frames) yield frame;
};

describe('translate/images protocols/openai-images', () => {
  it('validates JSON generations and multipart string edit parameters with accurate param fields', () => {
    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: '   ' }))
      .toMatchObject({ type: 'input-error', param: 'prompt' });
    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: 'hi', size: 'not-a-size' }))
      .toMatchObject({ type: 'input-error', param: 'size' });
    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: 'hi', background: 'checkerboard' as never }))
      .toMatchObject({ type: 'input-error', param: 'background' });
    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: 'hi', output_format: 'bmp' as never }))
      .toMatchObject({ type: 'input-error', param: 'output_format' });
    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: 'hi', output_compression: 150 }))
      .toMatchObject({ type: 'input-error', param: 'output_compression' });
    // JSON generations enforces strict number/boolean types (unlike multipart edits).
    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: 'hi', stream: 'true' as never }))
      .toMatchObject({ type: 'input-error', param: 'stream' });
    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: 'hi', n: '1' as never }))
      .toMatchObject({ type: 'input-error', param: 'n' });

    expect(parseOpenAIImagesEditsForGeminiGenerateContent({ images: [], parameters: { prompt: 'hi' } }))
      .toMatchObject({ type: 'input-error', param: 'image' });

    const parsedEdit = parseOpenAIImagesEditsForGeminiGenerateContent({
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
    expect(parsedEdit.type).toBe('ok');
    if (parsedEdit.type !== 'ok') return;
    const editTrip = routeOpenAIImagesEditsViaGeminiGenerateContent(
      parsedEdit.value,
      [{ mimeType: 'image/png', data: 'AQID' }],
    );
    expect(editTrip.type).toBe('trip');
    if (editTrip.type === 'trip') {
      expect(editTrip.target.generationConfig?.imageConfig).toEqual({
        background: 'OPAQUE',
        imageOutputOptions: { mimeType: 'image/webp', compressionQuality: 75 },
      });
    }
  });

  it('encodes CanonicalImageRequest to OpenAI Images generations/edits payloads and drops PNG compression', () => {
    const genTrip = routeCanonicalImageViaOpenAIImagesGenerations(
      {
        operation: 'generate',
        n: 2,
        aspectRatio: { label: '16:9', width: 16, height: 9 },
        background: 'opaque',
        outputFormat: 'png',
        outputCompression: 80,
      },
      'A teapot',
      { modelVersion: 'gpt-image-2' },
    );
    expect(genTrip.target).toEqual({
      prompt: 'A teapot',
      n: 2,
      size: '1536x1024',
      background: 'opaque',
      output_format: 'png',
    });

    const editTrip = routeCanonicalImageViaOpenAIImagesEdits(
      {
        operation: 'edit',
        n: 1,
        aspectRatio: { label: '9:16', width: 9, height: 16 },
        outputFormat: 'webp',
        outputCompression: 80,
      },
      'Edit',
      [{ name: 'image_0.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) }],
      { modelVersion: 'gpt-image-2' },
    );
    expect(editTrip.target.parameters).toEqual({
      prompt: 'Edit',
      n: 1,
      size: '1024x1536',
      output_format: 'webp',
      output_compression: 80,
    });
    expect(editTrip.target.images).toHaveLength(1);
  });

  it('adapts scalar OpenAI Images results to protocol frames and returns null when no inline b64_json is present', () => {
    const frames = openAIImagesResultToProtocolFrames(
      {
        created: 1_700_000_000,
        output_format: 'jpeg',
        background: 'opaque',
        size: '1536x1024',
        data: [{ b64_json: 'QUJD' }, { b64_json: 'REVG' }],
        usage: {
          input_tokens: 15,
          output_tokens: 747,
          total_tokens: 762,
          input_tokens_details: { text_tokens: 5, image_tokens: 10 },
          output_tokens_details: { text_tokens: 0, image_tokens: 747 },
        },
      },
      'edit',
    );
    expect(frames).toEqual([
      eventFrame({
        type: 'image_edit.completed',
        b64_json: 'QUJD',
        created_at: 1_700_000_000,
        background: 'opaque',
        output_format: 'jpeg',
        size: '1536x1024',
      }),
      eventFrame({
        type: 'image_edit.completed',
        b64_json: 'REVG',
        created_at: 1_700_000_000,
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
      }),
      doneFrame(),
    ]);

    expect(openAIImagesResultToProtocolFrames({ created: 1_700_000_000, data: [] }, 'generate')).toBeNull();
    expect(
      openAIImagesResultToProtocolFrames({ created: 1_700_000_000, data: [{ url: 'https://example.com/a.png' }] }, 'generate'),
    ).toBeNull();
  });

  it('streams OpenAI Images events to Gemini frames without fabricating responseId and translates in-band/HTTP errors', async () => {
    const trip = routeCanonicalImageViaOpenAIImagesGenerations(
      { operation: 'generate', n: 2 },
      'A lantern',
      { modelVersion: 'gpt-image-2' },
    );

    const outFrames = await collectFrames<GeminiGenerateContentStreamEvent>(trip.events(streamOf<OpenAIImagesStreamEvent>([
      eventFrame({
        type: 'image_generation.partial_image',
        partial_image_index: 0,
        b64_json: 'UEFSVA==',
        output_format: 'png',
      }),
      eventFrame({
        type: 'image_generation.completed',
        b64_json: 'QUJD',
        output_format: 'jpeg',
      }),
      eventFrame({
        type: 'image_generation.completed',
        b64_json: 'REVG',
        output_format: 'webp',
        usage: {
          input_tokens: 15,
          output_tokens: 747,
          total_tokens: 762,
          input_tokens_details: { text_tokens: 5, image_tokens: 10 },
          output_tokens_details: { text_tokens: 0, image_tokens: 747 },
        },
      }),
      doneFrame(),
    ])));

    expect(outFrames).toHaveLength(2);
    expect(outFrames[0]?.type).toBe('event');
    if (outFrames[0]?.type === 'event') {
      expect('responseId' in outFrames[0].event).toBe(false);
      expect(outFrames[0].event).toEqual({
        modelVersion: 'gpt-image-2',
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } }] },
            finishReason: 'STOP',
          },
          {
            index: 1,
            content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/webp', data: 'REVG' } }] },
            finishReason: 'STOP',
          },
        ],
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
      });
    }
    expect(outFrames[1]).toEqual(doneFrame());

    // OpenAI in-band content_policy_violation translates to Gemini 400 INVALID_ARGUMENT.
    const policyErrFrames = await collectFrames<GeminiGenerateContentStreamEvent>(trip.events(streamOf<OpenAIImagesStreamEvent>([
      eventFrame({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          code: 'content_policy_violation',
          message: 'Blocked by safety filter',
        },
      }),
    ])));
    expect(policyErrFrames[0]).toMatchObject({
      type: 'event',
      event: {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'Blocked by safety filter',
        },
      },
    });
    expect(policyErrFrames[1]).toEqual(doneFrame());

    // Empty OpenAI stream translates to Gemini 502 UNAVAILABLE error frame.
    const emptyErrFrames = await collectFrames<GeminiGenerateContentStreamEvent>(trip.events(streamOf<OpenAIImagesStreamEvent>([
      doneFrame(),
    ])));
    expect(emptyErrFrames[0]).toMatchObject({
      type: 'event',
      event: {
        error: {
          code: 502,
          status: 'UNAVAILABLE',
        },
      },
    });
    expect(emptyErrFrames[1]).toEqual(doneFrame());

    // HTTP error envelope translation.
    expect(trip.error(400, {
      error: { message: 'Safety policy rejected prompt', type: 'invalid_request_error', code: 'moderation_blocked' },
    })).toMatchObject({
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
