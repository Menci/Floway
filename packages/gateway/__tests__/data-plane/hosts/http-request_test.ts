import { describe, expect, it } from 'vitest';

import { parseHttpRequestBody } from '../../../src/data-plane/hosts/http-request.ts';
import { serializeBufferedHttpResponseBody } from '../../../src/data-plane/pipelines/common/lib/http-body.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

describe('parseHttpRequestBody', () => {
  it('parses empty, JSON (preserving raw numbers), malformed JSON, and invalid UTF-8 request bodies', async () => {
    expect(await parseHttpRequestBody(null)).toEqual({ kind: 'none' });
    expect(await parseHttpRequestBody(new Uint8Array(0))).toEqual({ kind: 'none' });

    const jsonParsed = await parseHttpRequestBody(
      textEncoder.encode('{"big":9007199254740993,"ok":true}'),
      'application/json',
    );
    expect(jsonParsed.kind).toBe('json');
    if (jsonParsed.kind !== 'json') throw new Error('expected json body');
    expect(textDecoder.decode(serializeBufferedHttpResponseBody(jsonParsed)!)).toBe('{"big":9007199254740993,"ok":true}');

    expect(await parseHttpRequestBody(textEncoder.encode('{broken'), 'application/json')).toEqual({
      kind: 'text',
      text: '{broken',
    });

    expect(await parseHttpRequestBody(new Uint8Array([0xff, 0xfe, 0x41]))).toEqual({
      kind: 'text',
      text: '\ufffd\ufffdA',
    });
  });

  it('parses multipart/form-data parts preserving repeated fields and uploaded file bytes, falling back to text when malformed', async () => {
    const form = new FormData();
    form.append('model', 'whisper-1');
    form.append('tag[]', 'a');
    form.append('tag[]', 'b');
    form.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'clip.wav', { type: 'audio/wav' }));
    const req = new Request('http://localhost/v1/audio/transcriptions', { method: 'POST', body: form });
    const bytes = new Uint8Array(await req.arrayBuffer());
    const contentType = req.headers.get('content-type');

    const parsed = await parseHttpRequestBody(bytes, contentType);
    expect(parsed).toEqual({
      kind: 'multipart',
      parts: [
        { name: 'model', value: 'whisper-1' },
        { name: 'tag[]', value: 'a' },
        { name: 'tag[]', value: 'b' },
        {
          name: 'file',
          value: {
            name: 'clip.wav',
            mediaType: 'audio/wav',
            bytes: new Uint8Array([1, 2, 3, 4]),
          },
        },
      ],
    });

    const malformed = await parseHttpRequestBody(
      textEncoder.encode('not-a-multipart-body'),
      'multipart/form-data; boundary=missing-boundary',
    );
    expect(malformed).toEqual({ kind: 'text', text: 'not-a-multipart-body' });
  });
});
