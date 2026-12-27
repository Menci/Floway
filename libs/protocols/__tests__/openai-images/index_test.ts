import { describe, expect, it } from 'vitest';

import { decodeSSEFrames, doneFrame, eventFrame } from '../../src/common/index.ts';
import {
  collectOpenAIImagesProtocolEventsToResult,
  createOpenAIImagesEventAccumulator,
  decodeOpenAIImagesStream,
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  isOpenAIImagesPartialImageEvent,
  openaiImagesProtocolFrameToSSEFrame,
  type OpenAIImagesResult,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamEvent,
} from '../../src/openai-images/index.ts';
import type { MaybeRaw } from '@floway-dev/json-shared';

const encoder = new TextEncoder();

const frames = (lines: readonly string[]) =>
  decodeSSEFrames((async function* () {
    for (const line of lines) {
      yield { ok: true as const, value: encoder.encode(line) };
    }
  })());

describe('decodeOpenAIImagesStream', () => {
  it('decodes partial_image frames followed by a completed event and ends cleanly', async () => {
    const items = [];
    for await (const item of decodeOpenAIImagesStream(frames([
      'event: image_generation.partial_image\n',
      'data: {"type":"image_generation.partial_image","partial_image_index":0,"b64_json":"AAA=","output_format":"png"}\n\n',
      'event: image_generation.completed\n',
      'data: {"type":"image_generation.completed","b64_json":"BBB=","output_format":"png","usage":{"input_tokens":10,"output_tokens":20}}\n\n',
    ]))) {
      items.push(item);
    }

    expect(items).toHaveLength(2);
    expect(items[0]?.ok).toBe(true);
    expect(items[1]?.ok).toBe(true);
    if (items[0]?.ok && items[1]?.ok) {
      expect(isOpenAIImagesPartialImageEvent(items[0].value.event)).toBe(true);
      expect(items[0].value.event.b64_json).toBe('AAA=');
      expect(isOpenAIImagesCompletedEvent(items[1].value.event)).toBe(true);
      expect(items[1].value.event.b64_json).toBe('BBB=');
    }
  });

  it('decodes in-band error events and terminates without synthesizing incomplete', async () => {
    const items = [];
    for await (const item of decodeOpenAIImagesStream(frames([
      'event: error\n',
      'data: {"type":"error","error":{"type":"image_generation_error","code":"content_policy_violation","message":"Blocked"}}\n\n',
    ]))) {
      items.push(item);
    }

    expect(items).toHaveLength(1);
    expect(items[0]?.ok).toBe(true);
    if (items[0]?.ok) {
      expect(isOpenAIImagesErrorEvent(items[0].value.event)).toBe(true);
    }
  });

  it('yields an incomplete stream error when EOF arrives without a completed event', async () => {
    const items = [];
    for await (const item of decodeOpenAIImagesStream(frames([
      'data: {"type":"image_edit.partial_image","partial_image_index":0,"b64_json":"AAA="}\n\n',
    ]))) {
      items.push(item);
    }

    expect(items).toHaveLength(2);
    expect(items[0]?.ok).toBe(true);
    expect(items[1]?.ok).toBe(false);
    if (items[1] && !items[1].ok) {
      expect(items[1].error.kind).toBe('incomplete');
    }
  });
});

describe('OpenAIImagesResult vs OpenAIImagesResultEx types', () => {
  it('keeps strict vendor usage assignable to sparse Ex usage while preserving named result fields', () => {
    const strictResult = {
      created: 1_700_000_000,
      data: [{ b64_json: 'AAA=' }],
      usage: {
        total_tokens: 30,
        input_tokens: 10,
        output_tokens: 20,
        input_tokens_details: { text_tokens: 10, image_tokens: 0 },
      },
    } satisfies OpenAIImagesResult;
    const sparseResult = {
      created: strictResult.created,
      data: strictResult.data,
      usage: { input_tokens: 10, input_tokens_details: { text_tokens: 10 } },
    } satisfies OpenAIImagesResultEx;
    const widened: OpenAIImagesResultEx = strictResult;
    const created: MaybeRaw<number> = widened.created;
    const b64: string | undefined = sparseResult.data?.[0]?.b64_json;

    expect(created).toBe(1_700_000_000);
    expect(b64).toBe('AAA=');
  });
});

describe('openaiImagesProtocolFrameToSSEFrame and collectOpenAIImagesProtocolEventsToResult', () => {
  it('renders SSE frames and collects completed events into OpenAIImagesResultEx', async () => {
    const completedEvent: OpenAIImagesStreamEvent = {
      type: 'image_generation.completed',
      created_at: 1_700_000_000,
      b64_json: 'BBB=',
      output_format: 'png',
      size: '1024x1024',
    };
    expect(openaiImagesProtocolFrameToSSEFrame(eventFrame(completedEvent))).toEqual({
      type: 'sse',
      event: 'image_generation.completed',
      data: JSON.stringify(completedEvent),
    });
    expect(openaiImagesProtocolFrameToSSEFrame(doneFrame())).toBeNull();

    const collected = await collectOpenAIImagesProtocolEventsToResult((async function* () {
      yield eventFrame<OpenAIImagesStreamEvent>({
        type: 'image_generation.partial_image',
        partial_image_index: 0,
        b64_json: 'AAA=',
      });
      yield eventFrame(completedEvent);
      yield eventFrame<OpenAIImagesStreamEvent>({
        type: 'image_generation.completed',
        created_at: 1_700_000_000,
        b64_json: 'CCC=',
        output_format: 'png',
        size: '1024x1024',
        usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      });
      yield doneFrame();
    })());
    expect(collected).toEqual({
      created: 1_700_000_000,
      data: [{ b64_json: 'BBB=' }, { b64_json: 'CCC=' }],
      output_format: 'png',
      size: '1024x1024',
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
    });

    const emptyAccumulator = createOpenAIImagesEventAccumulator();
    emptyAccumulator.accept({
      type: 'image_generation.partial_image',
      partial_image_index: 0,
      b64_json: 'AAA=',
    });
    expect(emptyAccumulator.result()).toBeNull();
  });
});
