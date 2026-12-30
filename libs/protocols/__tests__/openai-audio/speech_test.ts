import { describe, expect, it } from 'vitest';

import { decodeSSEFrames, type StreamResult } from '../../src/common/decode-stream.ts';
import { decodeOpenAIAudioSpeechStream } from '../../src/openai-audio/index.ts';

const encoder = new TextEncoder();

const chunksFrom = async function* (
  parts: readonly string[],
): AsyncGenerator<StreamResult<Uint8Array, string>> {
  for (const part of parts) {
    yield { ok: true, value: encoder.encode(part) };
  }
};

describe('decodeOpenAIAudioSpeechStream', () => {
  it('completes immediately on speech.audio.done without waiting for transport EOF', async () => {
    let hungReadResolved = false;
    const chunks = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
      yield {
        ok: true,
        value: encoder.encode(
          'event: speech.audio.delta\ndata: {"type":"speech.audio.delta","audio":"AAAA"}\n\n'
          + 'event: speech.audio.done\ndata: {"type":"speech.audio.done","usage":{"input_tokens":10,"output_tokens":50,"total_tokens":60}}\n\n',
        ),
      };
      await new Promise(() => {
        hungReadResolved = true;
      });
    })();

    const items = [];
    for await (const item of decodeOpenAIAudioSpeechStream(decodeSSEFrames(chunks))) {
      items.push(item);
    }

    expect(hungReadResolved).toBe(false);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ ok: true, value: { kind: 'sse', event: { type: 'speech.audio.delta', audio: 'AAAA' } } });
    expect(items[1]).toMatchObject({
      ok: true,
      value: { kind: 'sse', event: { type: 'speech.audio.done', usage: { input_tokens: 10, output_tokens: 50, total_tokens: 60 } } },
    });
  });

  it('yields wire error events as Ok and completes immediately without waiting for EOF', async () => {
    const chunks = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
      yield {
        ok: true,
        value: encoder.encode('data: {"error":{"message":"invalid voice","type":"invalid_request_error"}}\n\n'),
      };
      await new Promise(() => {});
    })();

    const items = [];
    for await (const item of decodeOpenAIAudioSpeechStream(decodeSSEFrames(chunks))) {
      items.push(item);
    }

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      ok: true,
      value: { kind: 'sse', event: { error: { message: 'invalid voice', type: 'invalid_request_error' } } },
    });
  });

  it('emits incomplete error on premature EOF or [DONE] without speech.audio.done', async () => {
    const eofItems = [];
    for await (const item of decodeOpenAIAudioSpeechStream(
      decodeSSEFrames(chunksFrom(['data: {"type":"speech.audio.delta","audio":"AAAA"}\n\n'])),
    )) {
      eofItems.push(item);
    }
    expect(eofItems).toHaveLength(2);
    expect(eofItems[1]).toMatchObject({ ok: false, error: { kind: 'incomplete' } });

    const doneItems = [];
    for await (const item of decodeOpenAIAudioSpeechStream(
      decodeSSEFrames(chunksFrom(['data: {"type":"speech.audio.delta","audio":"AAAA"}\n\ndata: [DONE]\n\n'])),
    )) {
      doneItems.push(item);
    }
    expect(doneItems).toHaveLength(2);
    expect(doneItems[1]).toMatchObject({ ok: false, error: { kind: 'incomplete' } });
  });

  it('reports aborted when signal aborts before done event', async () => {
    const controller = new AbortController();
    const chunks = (async function* (): AsyncGenerator<StreamResult<Uint8Array, string>> {
      yield { ok: true, value: encoder.encode('data: {"type":"speech.audio.delta","audio":"AAAA"}\n\n') };
      controller.abort('client-cancelled');
    })();

    const items = [];
    for await (const item of decodeOpenAIAudioSpeechStream(decodeSSEFrames(chunks), { signal: controller.signal })) {
      items.push(item);
    }
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ ok: true, value: { kind: 'sse', event: { type: 'speech.audio.delta', audio: 'AAAA' } } });
    expect(items[1]).toEqual({ ok: false, error: { kind: 'aborted', reason: 'client-cancelled' } });
  });
});
