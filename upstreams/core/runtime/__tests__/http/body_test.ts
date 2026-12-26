import { describe, expect, test } from 'vitest';

import {
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
  parseBufferedHttpBody,
  serializeHttpRequestBody,
} from '../../src/http/body.ts';
import { UpstreamContractError, type HttpResponseHead } from '../../src/http/types.ts';
import {
  isReplayableBody,
  readReplayableBody,
} from '@floway-dev/http';
import { isRawNumber, rawJsonNumber } from '@floway-dev/json-shared';
import { getHeader } from '@floway-dev/pipeline';
import { type UploadedFile } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

describe('serializeHttpRequestBody', () => {
  test('encodes multipart parts into streaming ReplayableBody preserving repeated fields, file bytes without copying, and replayability', async () => {
    const file: UploadedFile = {
      name: 'meeting.wav',
      mediaType: 'audio/wav',
      bytes: new Uint8Array([1, 2, 3, 4]),
    };
    const wire = serializeHttpRequestBody({
      kind: 'multipart',
      parts: [
        { name: 'file', value: file },
        { name: 'tag[]', value: 'a' },
        { name: 'tag[]', value: 'b' },
        { name: 'model', value: 'upstream-model' },
      ],
    }, []);

    const contentType = getHeader(wire.headers, 'content-type') ?? '';
    expect(contentType).toMatch(/^multipart\/form-data; boundary=[0-9a-f]{32}$/);
    expect(contentType.toLowerCase()).not.toContain('floway');
    expect(isReplayableBody(wire.body)).toBe(true);
    if (!isReplayableBody(wire.body)) return;

    // Verify file.bytes chunk is yielded directly without copying.
    const yieldedChunks: Uint8Array[] = [];
    const reader = wire.body.open().getReader();
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      yieldedChunks.push(step.value);
    }
    expect(yieldedChunks).toContain(file.bytes);

    // Verify two independent open() replays yield identical bytes matching declared contentLength.
    const first = await readReplayableBody(wire.body);
    const second = await readReplayableBody(wire.body);
    expect(first.byteLength).toBe(wire.body.contentLength);
    expect(second).toEqual(first);

    const form = await new Response(first, { headers: { 'content-type': contentType } }).formData();
    expect([...form.keys()]).toEqual(['file', 'tag[]', 'tag[]', 'model']);
    expect(form.getAll('tag[]')).toEqual(['a', 'b']);
    expect(form.get('model')).toBe('upstream-model');
    const uploaded = form.get('file');
    expect(uploaded).toBeInstanceOf(File);
    if (uploaded instanceof File) {
      expect(uploaded.name).toBe('meeting.wav');
      expect(uploaded.type).toBe('audio/wav');
      expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(file.bytes);
    }
  });

  test('defaults empty multipart file mediaType to application/octet-stream and rejects CR/LF media types', async () => {
    const wire = serializeHttpRequestBody({
      kind: 'multipart',
      parts: [
        { name: 'file', value: { name: 'raw.bin', mediaType: '', bytes: new Uint8Array([0xaa, 0xbb]) } },
      ],
    }, []);
    expect(isReplayableBody(wire.body)).toBe(true);
    if (!isReplayableBody(wire.body)) return;
    const text = new TextDecoder().decode(await readReplayableBody(wire.body));
    expect(text).toContain('Content-Type: application/octet-stream\r\n\r\n');

    expect(() => serializeHttpRequestBody({
      kind: 'multipart',
      parts: [
        { name: 'file', value: { name: 'bad.bin', mediaType: 'audio/wav\r\nX-Injected: 1', bytes: new Uint8Array([1]) } },
      ],
    }, [])).toThrow(TypeError);
  });

  test('encodes JSON body as streaming ReplayableBody, stamps content-type when absent, and replays identically', async () => {
    const wire = serializeHttpRequestBody({ kind: 'json', value: { hello: 'world', n: 42 } }, []);
    expect(getHeader(wire.headers, 'content-type')).toBe('application/json');
    expect(isReplayableBody(wire.body)).toBe(true);
    if (!isReplayableBody(wire.body)) return;

    const expected = textEncoder.encode('{"hello":"world","n":42}');
    expect(wire.body.contentLength).toBe(expected.byteLength);
    expect(await readReplayableBody(wire.body)).toEqual(expected);
    expect(await readReplayableBody(wire.body)).toEqual(expected);
  });
});

describe('parseBufferedHttpBody', () => {
  test('returns none for null, empty string, and empty byte arrays', () => {
    expect(parseBufferedHttpBody(null)).toEqual({ kind: 'none' });
    expect(parseBufferedHttpBody('')).toEqual({ kind: 'none' });
    expect(parseBufferedHttpBody(new Uint8Array(0))).toEqual({ kind: 'none' });
  });

  test('preserves raw number tokens for JSON content-type and for JSON objects/arrays without content-type', () => {
    const raw = '{"id":9007199254740993,"ratio":1.0,"ok":true}';
    for (const contentType of ['application/json', undefined, null, '']) {
      const parsed = parseBufferedHttpBody(textEncoder.encode(raw), contentType);
      expect(parsed.kind).toBe('json');
      if (parsed.kind !== 'json') return;

      const record = parsed.value as Record<string, unknown>;
      expect(isRawNumber(record.id)).toBe(true);
      expect(isRawNumber(record.ratio)).toBe(true);
      expect(JSON.stringify(parsed.value)).toBe(raw);
    }

    const parsedArray = parseBufferedHttpBody('[1,2]');
    expect(parsedArray).toEqual({ kind: 'json', value: [1, 2] });
  });

  test('never silently parses explicit non-JSON content types into json', () => {
    expect(parseBufferedHttpBody('{"ok":true}', 'text/plain')).toEqual({ kind: 'text', text: '{"ok":true}' });
    expect(parseBufferedHttpBody(textEncoder.encode('{"ok":true}'), 'text/plain; charset=utf-8')).toEqual({
      kind: 'text',
      text: '{"ok":true}',
    });
    expect(parseBufferedHttpBody('[1,2,3]', 'text/vtt')).toEqual({ kind: 'text', text: '[1,2,3]' });
    expect(parseBufferedHttpBody('{"html":true}', 'text/html')).toEqual({ kind: 'text', text: '{"html":true}' });
  });

  test('parses JSON primitives only when content-type is JSON, and falls back to text otherwise', () => {
    expect(parseBufferedHttpBody('"hello"', 'application/json')).toEqual({ kind: 'json', value: 'hello' });
    expect(parseBufferedHttpBody('42', 'application/problem+json; charset=utf-8')).toEqual({ kind: 'json', value: 42 });
    expect(parseBufferedHttpBody('"hello"', 'text/plain')).toEqual({ kind: 'text', text: '"hello"' });
    expect(parseBufferedHttpBody('42')).toEqual({ kind: 'text', text: '42' });
    expect(parseBufferedHttpBody('1.0')).toEqual({ kind: 'text', text: '1.0' });
    expect(parseBufferedHttpBody('9007199254740993')).toEqual({ kind: 'text', text: '9007199254740993' });
    expect(parseBufferedHttpBody('{broken', 'application/json')).toEqual({ kind: 'text', text: '{broken' });
    expect(parseBufferedHttpBody('   ', 'application/json')).toEqual({ kind: 'text', text: '   ' });
  });

  test('preserves invalid UTF-8 byte sequences losslessly as kind: bytes without U+FFFD replacement', () => {
    const raw = new Uint8Array([0xff, 0xfe, 0x7b, 0x7d]);
    const parsed = parseBufferedHttpBody(raw, 'application/json');
    expect(parsed).toEqual({ kind: 'bytes', bytes: raw });
    if (parsed.kind === 'bytes') {
      expect(Array.from(parsed.bytes)).toEqual([0xff, 0xfe, 0x7b, 0x7d]);
    }
  });
});

describe('formatBufferedBodySnippet', () => {
  test('formats none, empty text, bytes, verbatim bodies, and truncates past maxChars', () => {
    expect(formatBufferedBodySnippet({ kind: 'none' })).toBe('<empty>');
    expect(formatBufferedBodySnippet({ kind: 'text', text: '' })).toBe('<empty>');
    expect(formatBufferedBodySnippet({ kind: 'text', text: 'short text' })).toBe('short text');
    expect(formatBufferedBodySnippet({ kind: 'text', text: 'X'.repeat(20) }, 8)).toBe('XXXXXXXX...[truncated]');
    expect(formatBufferedBodySnippet({ kind: 'bytes', bytes: new Uint8Array(0) })).toBe('<empty>');
    expect(formatBufferedBodySnippet({ kind: 'bytes', bytes: new Uint8Array([0xff, 0xfe, 0x7b, 0x7d]) })).toBe('\uFFFD\uFFFD{}');
    expect(formatBufferedBodySnippet({ kind: 'bytes', bytes: textEncoder.encode('B'.repeat(20)) }, 6)).toBe('BBBBBB...[truncated]');

    const parsed = parseBufferedHttpBody('{"big":9007199254740993}');
    expect(formatBufferedBodySnippet(parsed)).toBe('{"big":9007199254740993}');
    expect(formatBufferedBodySnippet({ kind: 'json', value: { payload: 'A'.repeat(1200) } })).toBe(
      `${JSON.stringify({ payload: 'A'.repeat(1200) }).slice(0, 1024)}...[truncated]`,
    );
  });
});

describe('decodeJsonObjectFromBufferedBody', () => {
  const head: HttpResponseHead = {
    status: 200,
    headers: [
      ['content-type', 'application/json'],
      ['x-trace', 't-1'],
    ],
  };

  test('returns ok object payload when buffered body is a JSON object', () => {
    const result = decodeJsonObjectFromBufferedBody<{ readonly id: string }>(
      { kind: 'json', value: { id: 'ok-1' } },
      head,
    );
    expect(result).toEqual({ ok: true, value: { id: 'ok-1' } });
  });

  test('returns err UpstreamContractError with head metadata on empty, text, bytes, or non-object JSON bodies', () => {
    const cases: readonly { readonly body: Parameters<typeof decodeJsonObjectFromBufferedBody>[0]; readonly snippet: string; readonly messagePart: string }[] = [
      { body: { kind: 'none' }, snippet: '<empty>', messagePart: 'empty body' },
      { body: { kind: 'text', text: '   ' }, snippet: '<empty>', messagePart: 'empty body' },
      { body: { kind: 'text', text: '{broken' }, snippet: '{broken', messagePart: 'invalid JSON' },
      { body: { kind: 'bytes', bytes: new Uint8Array([0xff, 0xfe, 0x7b, 0x7d]) }, snippet: '\uFFFD\uFFFD{}', messagePart: 'invalid JSON' },
      { body: { kind: 'json', value: [1, 2, 3] }, snippet: '[1,2,3]', messagePart: 'non-object JSON' },
      { body: { kind: 'json', value: 'just-a-string' }, snippet: '"just-a-string"', messagePart: 'non-object JSON' },
      { body: { kind: 'json', value: null }, snippet: 'null', messagePart: 'non-object JSON' },
      { body: { kind: 'json', value: rawJsonNumber('1.0') }, snippet: '1.0', messagePart: 'non-object JSON' },
    ];

    for (const item of cases) {
      const decoded = decodeJsonObjectFromBufferedBody(item.body, head);
      expect(decoded.ok).toBe(false);
      if (!decoded.ok) {
        expect(decoded.error).toBeInstanceOf(UpstreamContractError);
        expect(decoded.error.message).toContain(item.messagePart);
        expect(decoded.error.status).toBe(200);
        expect(decoded.error.contentType).toBe('application/json');
        expect(decoded.error.bodySnippet).toBe(item.snippet);
        expect(getHeader(decoded.error.headers ?? [], 'x-trace')).toBe('t-1');
      }
    }
  });
});
