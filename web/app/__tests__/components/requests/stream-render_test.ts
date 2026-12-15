import { describe, expect, it } from 'vitest';

import {
  collectKindFromTargetApi,
  collectStream,
  detectCollectKind,
  renderStreamEvents,
  streamEventsCopyText,
} from '../../../src/components/requests/stream-render';
import type { DumpStreamEvent } from '@floway-dev/gateway-contracts';

const event = (frame: DumpStreamEvent['frame']): DumpStreamEvent => ({ frame, ts: 1 });

describe('GenerateContent bare errors', () => {
  const error = { error: { code: 500, status: 'INTERNAL', message: 'failure' } };
  it('copies the bare JSON error after normal SSE chunks', () => {
    const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }] };
    expect(streamEventsCopyText('gemini-generate-content', [event({ type: 'event', event: chunk }), event({ type: 'event', event: error })])).toBe(`data: ${JSON.stringify(chunk)}\n\n${JSON.stringify(error)}`);
  });
});

describe('OpenAI Images stream rendering', () => {
  it('maps image target APIs and paths, collects completed events, and renders SSE frames', async () => {
    expect(detectCollectKind('/v1/images/generations')).toBe('openai-images');
    expect(detectCollectKind('/v1/images/edits')).toBe('openai-images');
    expect(collectKindFromTargetApi('openaiImagesGenerations')).toBe('openai-images');
    expect(collectKindFromTargetApi('openaiImagesEdits')).toBe('openai-images');

    const completed = {
      type: 'image_generation.completed',
      created_at: 1_700_000_000,
      b64_json: 'AQID',
      output_format: 'png',
    };
    const events = [event({ type: 'event', event: completed }), event({ type: 'done' })];
    expect(await collectStream('openai-images', events)).toEqual({
      result: {
        created: 1_700_000_000,
        data: [{ b64_json: 'AQID' }],
        output_format: 'png',
      },
      error: null,
      truncated: false,
    });
    expect(renderStreamEvents('openai-images', [event({ type: 'event', event: completed })])).toEqual([{
      event: 'image_generation.completed',
      text: JSON.stringify(completed, null, 2),
      parseError: null,
      timestamp: 1,
    }]);
  });
});
