import { describe, expect, it } from 'vitest';

import {
  parseGeminiGenerateContentImageRequest,
  parseOpenAIImagesEditsForGeminiGenerateContent,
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

describe('translate/images protocols/gemini-generate-content', () => {
  it('normalizes multi-turn Gemini requests (keeping user text and all non-thought images) and rejects invalid parts with param', () => {
    const parsed = parseGeminiGenerateContentImageRequest({
      systemInstruction: { parts: [{ text: 'Studio lighting.' }, { text: 'internal', thought: true }] },
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'Draw a ceramic teapot.' },
            { inlineData: { mimeType: 'image/png', data: 'AQID' } },
          ],
        },
        {
          role: 'model',
          parts: [
            { text: 'Here is your ceramic teapot!' },
            { text: 'internal reasoning', thought: true },
            { inlineData: { mimeType: 'image/png', data: 'THOUGHT' }, thought: true },
            { inlineData: { mimeType: 'image/jpeg', data: 'BAUG' } },
          ],
        },
        {
          role: 'user',
          parts: [{ text: 'Make the glaze cobalt blue.' }],
        },
      ],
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
      type: 'ok',
      value: {
        request: {
          operation: 'edit',
          n: 2,
          aspectRatio: { label: '16:9', width: 16, height: 9 },
          background: 'transparent',
          outputFormat: 'webp',
          outputCompression: 80,
        },
        promptSegments: ['Studio lighting.', 'Draw a ceramic teapot.', 'Make the glaze cobalt blue.'],
        inputImages: [
          { mimeType: 'image/png', data: 'AQID' },
          { mimeType: 'image/jpeg', data: 'BAUG' },
        ],
      },
    });

    expect(parseGeminiGenerateContentImageRequest({
      tools: [{ googleSearch: {} }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    })).toMatchObject({ type: 'input-error', param: 'tools' });

    expect(parseGeminiGenerateContentImageRequest({
      systemInstruction: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    })).toMatchObject({ type: 'input-error', param: 'systemInstruction' });

    expect(parseGeminiGenerateContentImageRequest({
      contents: [{ role: 'user', parts: [{ functionCall: { name: 'foo', args: {} } }] }],
    })).toMatchObject({ type: 'input-error', param: 'contents' });

    expect(parseGeminiGenerateContentImageRequest({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AQID' } }] }],
    })).toMatchObject({ type: 'input-error', param: 'contents' });

    expect(parseGeminiGenerateContentImageRequest({
      contents: [{ role: 'user', parts: [{ text: 'hi', inlineData: { mimeType: 'image/png', data: 'AQID' } } as never] }],
    })).toMatchObject({ type: 'input-error', param: 'contents' });

    expect(parseGeminiGenerateContentImageRequest({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageSize: '99K' } },
    })).toMatchObject({ type: 'input-error', param: 'generationConfig.imageConfig.imageSize' });

    expect(parseGeminiGenerateContentImageRequest({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { imageConfig: { imageOutputOptions: { mimeType: 'image/jpeg', compressionQuality: 101 } } },
    })).toMatchObject({
      type: 'input-error',
      param: 'generationConfig.imageConfig.imageOutputOptions.compressionQuality',
    });
  });

  it('parses edit incompatibilities once and routes OpenAI Images requests to Gemini payloads', () => {
    const validEdit = {
      images: [{ type: 'inline' as const, reference: { image_url: 'data:image/png;base64,AQID' } }],
      parameters: { prompt: 'Make sky violet', size: '1536x1024', background: 'transparent', output_format: 'jpeg', output_compression: '85' },
    };
    const parsedEdit = parseOpenAIImagesEditsForGeminiGenerateContent(validEdit);
    expect(parsedEdit.type).toBe('ok');

    expect(parseOpenAIImagesEditsForGeminiGenerateContent({
      ...validEdit,
      mask: { type: 'inline', reference: { image_url: 'data:image/png;base64,AQID' } },
    })).toMatchObject({ type: 'input-error', param: 'mask' });

    expect(parseOpenAIImagesEditsForGeminiGenerateContent({
      ...validEdit,
      parameters: { prompt: 'Make sky violet', n: '2' },
    })).toMatchObject({ type: 'input-error', param: 'n' });

    expect(parseOpenAIImagesEditsForGeminiGenerateContent({
      ...validEdit,
      parameters: { prompt: 'Make sky violet', response_format: 'url' },
    })).toMatchObject({ type: 'input-error', param: 'response_format' });

    if (parsedEdit.type !== 'ok') return;
    const editTrip = routeOpenAIImagesEditsViaGeminiGenerateContent(
      parsedEdit.value,
      [{ mimeType: 'image/png', data: 'AQID' }],
      { created: 1_700_000_000 },
    );
    expect(editTrip.type).toBe('trip');
    if (editTrip.type === 'trip') {
      expect(editTrip.target).toEqual({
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
      });
    }

    expect(routeOpenAIImagesGenerationsViaGeminiGenerateContent({ prompt: 'hi', n: 2 }))
      .toMatchObject({ type: 'input-error', param: 'n' });
  });

  it('streams multi-image Gemini outputs into OpenAI completed frames and distinguishes policy refusal vs empty vs in-band error', async () => {
    const trip = routeOpenAIImagesGenerationsViaGeminiGenerateContent(
      {
        prompt: 'A ceramic teapot',
        size: '1536x1024',
        background: 'opaque',
        quality: 'high',
      },
      { created: 1_700_000_000 },
    );
    expect(trip.type).toBe('trip');
    if (trip.type !== 'trip') return;

    // Multi-image Gemini output skips thought parts and emits one .completed frame per image, usage on last, ending with doneFrame.
    const multiFrames = await collectFrames<OpenAIImagesStreamEvent>(trip.events(streamOf<GeminiGenerateContentStreamEvent>([
      eventFrame({
        candidates: [{
          index: 0,
          content: {
            role: 'model',
            parts: [
              { text: 'internal thoughts', thought: true },
              { inlineData: { mimeType: 'image/jpeg', data: 'QUJD' }, thoughtSignature: 'sig_1' },
              { inlineData: { mimeType: 'image/png', data: 'REVG' } },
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
      }),
      doneFrame(),
    ])));

    expect(multiFrames).toHaveLength(3);
    expect(multiFrames[0]).toEqual(eventFrame({
      type: 'image_generation.completed',
      b64_json: 'QUJD',
      created_at: 1_700_000_000,
      background: 'opaque',
      output_format: 'jpeg',
      size: '1536x1024',
      quality: 'high',
    }));
    expect(multiFrames[1]).toEqual(eventFrame({
      type: 'image_generation.completed',
      b64_json: 'REVG',
      created_at: 1_700_000_000,
      background: 'opaque',
      output_format: 'png',
      size: '1536x1024',
      quality: 'high',
      usage: {
        input_tokens: 1131,
        output_tokens: 797,
        total_tokens: 1928,
        input_tokens_details: { text_tokens: 11, image_tokens: 1120 },
        output_tokens_details: { text_tokens: 50, image_tokens: 747 },
      },
    }));
    expect(multiFrames[2]).toEqual(doneFrame());

    // Policy refusal (`SAFETY` or `promptFeedback.blockReason`) maps to content_policy_violation (400).
    const safetyFrames = await collectFrames<OpenAIImagesStreamEvent>(trip.events(streamOf<GeminiGenerateContentStreamEvent>([
      eventFrame({
        candidates: [{
          index: 0,
          content: { role: 'model', parts: [{ text: 'I cannot generate that image.' }] },
          finishReason: 'SAFETY',
        }],
      }),
      doneFrame(),
    ])));
    expect(safetyFrames[0]).toMatchObject({
      type: 'event',
      event: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          code: 'content_policy_violation',
        },
      },
    });
    if (safetyFrames[0]?.type === 'event' && safetyFrames[0].event.type === 'error') {
      const msg = (safetyFrames[0].event.error as { message?: string }).message ?? '';
      expect(msg).toContain('SAFETY');
      expect(msg).toContain('I cannot generate that image.');
    }
    expect(safetyFrames[1]).toEqual(doneFrame());

    const blockedPromptFrames = await collectFrames<OpenAIImagesStreamEvent>(trip.events(streamOf<GeminiGenerateContentStreamEvent>([
      eventFrame({
        promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
      }),
      doneFrame(),
    ])));
    expect(blockedPromptFrames[0]).toMatchObject({
      type: 'event',
      event: {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          code: 'content_policy_violation',
        },
      },
    });

    // Plain-text / NO_IMAGE without safety block maps to server_error (502).
    const emptyFrames = await collectFrames<OpenAIImagesStreamEvent>(trip.events(streamOf<GeminiGenerateContentStreamEvent>([
      eventFrame({
        candidates: [{
          index: 0,
          content: { role: 'model', parts: [{ text: 'Try rephrasing.' }] },
          finishReason: 'NO_IMAGE',
        }],
      }),
      doneFrame(),
    ])));
    expect(emptyFrames[0]).toMatchObject({
      type: 'event',
      event: {
        type: 'error',
        error: {
          type: 'server_error',
          code: 'bad_gateway',
        },
      },
    });
    expect(emptyFrames[1]).toEqual(doneFrame());

    // In-band Gemini RPC error frame maps through IR preserving code + rate_limit_error type.
    const inBandErrorFrames = await collectFrames<OpenAIImagesStreamEvent>(trip.events(streamOf<GeminiGenerateContentStreamEvent>([
      eventFrame({
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
      }),
    ])));
    expect(inBandErrorFrames[0]).toMatchObject({
      type: 'event',
      event: {
        type: 'error',
        error: {
          message: 'Quota exceeded',
          type: 'rate_limit_error',
          provider_specific_fields: { code: 429, status: 'RESOURCE_EXHAUSTED' },
        },
      },
    });
    expect(inBandErrorFrames[1]).toEqual(doneFrame());

    // HTTP error translator handles streaming array envelope.
    expect(trip.error(429, [{
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' },
    }])).toMatchObject({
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
