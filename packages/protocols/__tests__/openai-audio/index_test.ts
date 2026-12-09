import { describe, expect, it } from 'vitest';

import { decodeSSEFrames, type StreamResult } from '../../src/common/decode-stream.ts';
import { decodeOpenAIAudioTranscriptionsStream } from '../../src/openai-audio/index.ts';

const encoder = new TextEncoder();

const chunksFrom = async function* (
  parts: readonly string[],
): AsyncGenerator<StreamResult<Uint8Array, string>> {
  for (const part of parts) {
    yield { ok: true, value: encoder.encode(part) };
  }
};

describe('decodeOpenAIAudioTranscriptionsStream', () => {
  it('completes immediately on transcript.text.done without waiting for transport EOF', async () => {
    let hungReadResolved = false;
    const chunks = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
      yield {
        ok: true,
        value: encoder.encode(
          'event: transcript.text.delta\ndata: {"type":"transcript.text.delta","delta":"hi"}\n\n'
          + 'event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"hi"}\n\n',
        ),
      };
      await new Promise(() => {
        hungReadResolved = true;
      });
    })();

    const items = [];
    for await (const item of decodeOpenAIAudioTranscriptionsStream(decodeSSEFrames(chunks))) {
      items.push(item);
    }

    expect(hungReadResolved).toBe(false);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ ok: true, value: { event: { type: 'transcript.text.delta', delta: 'hi' } } });
    expect(items[1]).toMatchObject({ ok: true, value: { event: { type: 'transcript.text.done', text: 'hi' } } });
  });

  it('yields valid wire error events as Ok and completes immediately without waiting for EOF', async () => {
    const chunks = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
      yield {
        ok: true,
        value: encoder.encode('data: {"error":{"message":"bad audio","type":"invalid_request_error"}}\n\n'),
      };
      await new Promise(() => {});
    })();

    const items = [];
    for await (const item of decodeOpenAIAudioTranscriptionsStream(decodeSSEFrames(chunks))) {
      items.push(item);
    }

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      ok: true,
      value: { event: { error: { message: 'bad audio', type: 'invalid_request_error' } } },
    });
  });

  it('emits incomplete error on premature EOF or [DONE] without transcript.text.done', async () => {
    const eofItems = [];
    for await (const item of decodeOpenAIAudioTranscriptionsStream(
      decodeSSEFrames(chunksFrom(['data: {"type":"transcript.text.delta","delta":"partial"}\n\n'])),
    )) {
      eofItems.push(item);
    }
    expect(eofItems).toHaveLength(2);
    expect(eofItems[1]).toEqual({
      ok: false,
      error: {
        kind: 'incomplete',
        message: 'OpenAI Transcriptions stream ended without a transcript.text.done event.',
      },
    });

    const doneItems = [];
    for await (const item of decodeOpenAIAudioTranscriptionsStream(
      decodeSSEFrames(chunksFrom(['data: {"type":"transcript.text.delta","delta":"partial"}\n\ndata: [DONE]\n\n'])),
    )) {
      doneItems.push(item);
    }
    expect(doneItems).toHaveLength(2);
    expect(doneItems[1]).toMatchObject({ ok: false, error: { kind: 'incomplete' } });
  });

  it('reports aborted instead of incomplete when signal aborts before done event', async () => {
    const controller = new AbortController();
    const chunks = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
      yield { ok: true, value: encoder.encode('data: {"type":"transcript.text.delta","delta":"part"}\n\n') };
      controller.abort('client-cancelled');
    })();

    const items = [];
    for await (const item of decodeOpenAIAudioTranscriptionsStream(decodeSSEFrames(chunks), { signal: controller.signal })) {
      items.push(item);
    }
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ ok: true, value: { event: { type: 'transcript.text.delta', delta: 'part' } } });
    expect(items[1]).toEqual({ ok: false, error: { kind: 'aborted', reason: 'client-cancelled' } });
  });
});
