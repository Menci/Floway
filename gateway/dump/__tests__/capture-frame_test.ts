import { expect, test } from 'vitest';

import { encodeCaptureFrame, openCaptureFrame } from '../src/capture-frame.ts';
import { bytesToStream, readStreamBytes } from '../src/stream.ts';
import type { DumpCapture, DumpWriteBody, DumpWriteCapture, StoredDumpUpstreamResponse } from '@floway-dev/gateway-contracts';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const body = (bytes: Uint8Array): DumpWriteBody => ({ byteLength: bytes.byteLength, open: () => bytesToStream(bytes) });

const collect = async (chunks: AsyncIterable<Uint8Array>): Promise<string> => {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return new TextDecoder().decode(out);
};

const roundTrip = async (capture: DumpWriteCapture, responseContentType: string, upstream?: StoredDumpUpstreamResponse) => {
  const frame = await openCaptureFrame(await encodeCaptureFrame(capture, responseContentType, upstream, 'test record'));
  const rendered = {
    capture: JSON.parse(await collect(frame.renderCapture())) as DumpCapture,
    upstream: frame.hasUpstream ? JSON.parse(await collect(frame.renderUpstream())) as unknown : undefined,
  };
  await frame.cancel();
  return rendered;
};

test('a capture frame renders every body in the wire shape, redacting credentials by header name', async () => {
  const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
  const rendered = await roundTrip({
    exchanges: [{
      upstreamId: 'u1',
      request: {
        url: 'https://upstream.test',
        method: 'POST',
        headers: [['authorization', 'Bearer secret'], ['content-type', 'application/json']],
        body: body(utf8('{"model":"x","text":"中文 \\ \\" \\n"}')),
      },
      response: {
        status: 200,
        headers: [['x-api-key', 'secret'], ['content-type', 'application/octet-stream']],
        body: body(binary),
        complete: false,
        error: 'socket reset',
      },
      error: null,
    }, {
      upstreamId: 'u2',
      request: { url: 'https://other.test', method: 'GET', headers: [], body: body(new Uint8Array(0)) },
      response: null,
      error: 'dial failed',
    }],
    response: { body: body(utf8('downstream')), complete: true, error: null },
  }, 'text/plain');

  expect(rendered.capture).toEqual({
    exchanges: [{
      upstreamId: 'u1',
      request: {
        url: 'https://upstream.test',
        method: 'POST',
        headers: [['authorization', '[redacted]'], ['content-type', 'application/json']],
        body: { encoding: 'utf8', data: '{"model":"x","text":"中文 \\ \\" \\n"}' },
      },
      response: {
        status: 200,
        headers: [['x-api-key', '[redacted]'], ['content-type', 'application/octet-stream']],
        body: { encoding: 'base64', data: '//4AAQ==' },
        complete: false,
        error: 'socket reset',
      },
      error: null,
    }, {
      upstreamId: 'u2',
      request: { url: 'https://other.test', method: 'GET', headers: [], body: { encoding: 'base64', data: '' } },
      response: null,
      error: 'dial failed',
    }],
    response: { body: { encoding: 'utf8', data: 'downstream' }, complete: true, error: null },
  });
  expect(rendered.upstream).toBeUndefined();
});

test('a capture frame carries the translated upstream view after the capture bodies', async () => {
  const capture: DumpWriteCapture = {
    exchanges: [{
      upstreamId: 'u',
      request: { url: 'https://u.test', method: 'POST', headers: [], body: body(utf8('req')) },
      response: { status: 200, headers: [], body: body(utf8('resp')), complete: true, error: null },
      error: null,
    }],
  };
  const events = [{ ts: 1, frame: { type: 'event' as const, event: { text: 'hi' } } }, { ts: 2, frame: { type: 'done' as const } }];

  expect((await roundTrip(capture, '', { status: 200, headers: [['set-cookie', 'secret']], body: { type: 'stream', events } })).upstream).toEqual({
    status: 200,
    headers: [['set-cookie', '[redacted]']],
    body: { type: 'stream', events },
  });
  expect((await roundTrip(capture, '', { status: 502, headers: [['content-type', 'application/json']], body: { type: 'bytes', body: utf8('{"error":1}') } })).upstream).toEqual({
    status: 502,
    headers: [['content-type', 'application/json']],
    body: { type: 'bytes', body: { encoding: 'utf8', data: '{"error":1}' } },
  });
  expect((await roundTrip(capture, '', { status: null, headers: [], body: { type: 'none' } })).upstream).toEqual({
    status: null,
    headers: [],
    body: { type: 'none' },
  });
});

test('a capture frame stores each body once as raw bytes', async () => {
  const payload = utf8('x'.repeat(100_000));
  const stream = await encodeCaptureFrame({
    exchanges: [{
      upstreamId: 'u',
      request: { url: 'https://u.test', method: 'POST', headers: [['content-type', 'text/plain']], body: body(payload) },
      response: null,
      error: null,
    }],
  }, '', undefined, 'test record');
  const stored = await readStreamBytes(stream);
  const newline = stored.indexOf(0x0a);
  expect(JSON.parse(new TextDecoder().decode(stored.subarray(0, newline)))).toMatchObject({
    capture: { exchanges: [{ request: { body: { encoding: 'utf8', byteLength: 100_000 } } }] },
  });
  expect(stored.byteLength - newline - 1).toBe(100_000);
});

test('encoding a capture frame fails when a body is not the length it declared', async () => {
  const lying: DumpWriteBody = { byteLength: 10, open: () => bytesToStream(utf8('short')) };
  const stream = await encodeCaptureFrame({
    exchanges: [{
      upstreamId: 'u',
      request: { url: 'https://u.test', method: 'POST', headers: [], body: lying },
      response: null,
      error: null,
    }],
  }, '', undefined, 'test record');
  await expect(readStreamBytes(stream)).rejects.toThrow('is 5 bytes but its header declares 10');
});

test('opening a truncated capture frame fails instead of rendering a partial body', async () => {
  const stored = await readStreamBytes(await encodeCaptureFrame({
    exchanges: [{
      upstreamId: 'u',
      request: { url: 'https://u.test', method: 'POST', headers: [], body: body(utf8('0123456789')) },
      response: null,
      error: null,
    }],
  }, '', undefined, 'test record'));
  const frame = await openCaptureFrame(bytesToStream(stored.subarray(0, stored.byteLength - 4)));
  await expect(collect(frame.renderCapture())).rejects.toThrow('truncated');
  await frame.cancel();
});
