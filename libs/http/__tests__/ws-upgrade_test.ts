// RFC 6455 vectors covering the upgrade handshake (accept-key validation,
// non-101 reject, missing/wrong accept reject), the frame parser
// (length-form boundaries, control-frame skip, ping→pong roundtrip,
// rejection of masked server frames), and a full wire-byte round-trip
// where a fake server completes the handshake, sends a small frame, and
// the client surfaces the unmasked payload to its consumer.

import { sha1 } from '@noble/hashes/legacy.js';
import { describe, expect, it } from 'vitest';

import {
  WebSocketUpgradeRejectedError,
  type NativeWebSocketLike,
  type ReplayableBody,
  type WebSocketMessage,
} from '../src/index.ts';
import { wrapNativeWebSocket, wsConnectViaFetch } from '../src/ws-fetch.ts';
import { wsConnectOnStream, wsUpgradeAndFrame } from '../src/ws-upgrade.ts';
import { makeFakeDuplex } from './test-utils.ts';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const base64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
};
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (u: Uint8Array): string => new TextDecoder().decode(u);

const parseUpgradeRequest = (raw: Uint8Array): { method: string; path: string; headers: Map<string, string> } => {
  const text = dec(raw);
  const idx = text.indexOf('\r\n\r\n');
  if (idx < 0) throw new Error('upgrade request not terminated');
  const lines = text.slice(0, idx).split('\r\n');
  const [method, path] = lines.shift()!.split(' ');
  const headers = new Map<string, string>();
  for (const line of lines) {
    const c = line.indexOf(':');
    headers.set(line.slice(0, c).toLowerCase(), line.slice(c + 1).trim());
  }
  return { method: method!, path: path!, headers };
};

const buildAcceptHeader = (clientKey: string): string => base64(sha1(enc(clientKey + WS_GUID)));

const standardHandshakeReply = (clientKey: string): string => {
  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${buildAcceptHeader(clientKey)}`,
    '',
    '',
  ].join('\r\n');
};

const buildServerFrame = (
  opcode: number,
  payload: Uint8Array,
  fin: boolean = true,
): Uint8Array => {
  const len = payload.byteLength;
  let header: number[];
  if (len <= 125) {
    header = [(fin ? 0x80 : 0) | opcode, len];
  } else if (len <= 0xffff) {
    header = [(fin ? 0x80 : 0) | opcode, 126, (len >> 8) & 0xff, len & 0xff];
  } else {
    const hi = Math.floor(len / 0x100000000);
    const lo = len >>> 0;
    header = [
      (fin ? 0x80 : 0) | opcode, 127,
      (hi >> 24) & 0xff, (hi >> 16) & 0xff, (hi >> 8) & 0xff, hi & 0xff,
      (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff,
    ];
  }
  const out = new Uint8Array(header.length + len);
  out.set(header);
  out.set(payload, header.length);
  return out;
};

// Strip the mask + reveal the (opcode, fin, payload) of one client frame.
const parseClientFrame = (
  buf: Uint8Array,
): { opcode: number; fin: boolean; payload: Uint8Array; consumed: number } | null => {
  if (buf.byteLength < 2) return null;
  const fin = (buf[0]! & 0x80) !== 0;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  if (!masked) throw new Error('client frame is not masked');
  const len7 = buf[1]! & 0x7f;
  let off = 2;
  let payloadLen: number;
  if (len7 <= 125) {
    payloadLen = len7;
  } else if (len7 === 126) {
    if (buf.byteLength < 4) return null;
    payloadLen = (buf[2]! << 8) | buf[3]!;
    off = 4;
  } else {
    if (buf.byteLength < 10) return null;
    let n = 0;
    for (let i = 0; i < 8; i++) n = (n * 256) + buf[2 + i]!;
    payloadLen = n;
    off = 10;
  }
  if (buf.byteLength < off + 4 + payloadLen) return null;
  const maskKey = buf.subarray(off, off + 4);
  const masked_payload = buf.subarray(off + 4, off + 4 + payloadLen);
  const payload = new Uint8Array(payloadLen);
  for (let i = 0; i < payloadLen; i++) payload[i] = masked_payload[i]! ^ maskKey[i & 3]!;
  return { opcode, fin, payload, consumed: off + 4 + payloadLen };
};

describe('wsUpgradeAndFrame — handshake', () => {

  it('rejects a non-101 status', async () => {
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await new Promise(r => setTimeout(r, 0));
    fake.respond('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    await expect(upgrade).rejects.toMatchObject({
      name: 'HttpProtocolError',
      code: 'BAD_STATUS_LINE',
    });
  });

  it('rejects a wrong Sec-WebSocket-Accept value', async () => {
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await new Promise(r => setTimeout(r, 0));
    fake.respond([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      '',
      '',
    ].join('\r\n'));
    await expect(upgrade).rejects.toMatchObject({
      code: 'BAD_HEADERS',
    });
  });

  it('rejects a server-selected subprotocol the client did not offer', async () => {
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, {
      host: 'h',
      path: '/',
      subprotocols: ['chat'],
    });
    await new Promise(r => setTimeout(r, 0));
    const key = parseUpgradeRequest(fake.written()).headers.get('sec-websocket-key')!;
    fake.respond([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${buildAcceptHeader(key)}`,
      'Sec-WebSocket-Protocol: superchat',
      '',
      '',
    ].join('\r\n'));
    await expect(upgrade).rejects.toMatchObject({
      code: 'BAD_HEADERS',
    });
  });

  it('rejects a caller attempt to override Host', async () => {
    const fake = makeFakeDuplex();
    await expect(wsUpgradeAndFrame(fake, {
      host: 'h',
      path: '/',
      headers: [['Host', 'other.example']],
    })).rejects.toMatchObject({
      code: 'BAD_HEADERS',
    });
  });

  // The path is interpolated into `GET ${path} HTTP/1.1` and the host into
  // the `Host:` line. CR/LF/SP/NUL bytes would split the request line or
  // header section and inject a forged head onto the wire — same anti-
  // smuggling defense the headers validators close.
  const tryUpgrade = async (overrides: { host?: string; path?: string }): Promise<unknown> => {
    const fake = makeFakeDuplex();
    return await wsUpgradeAndFrame(fake, {
      host: overrides.host ?? 'h',
      path: overrides.path ?? '/',
    }).catch((e: unknown) => e);
  };

  it('rejects a path containing CR (CRLF injection prevention)', async () => {
    expect(await tryUpgrade({ path: '/foo\rEvil: 1' })).toMatchObject({ code: 'BAD_HEADERS' });
  });
});

describe('wsUpgradeAndFrame — frame layer round-trip', () => {
  const completeHandshake = async (fake: ReturnType<typeof makeFakeDuplex>): Promise<void> => {
    await new Promise(r => setTimeout(r, 0));
    const key = parseUpgradeRequest(fake.written()).headers.get('sec-websocket-key')!;
    fake.respond(standardHandshakeReply(key));
  };

  // Read one client frame off `fake.written()` past any bytes already
  // consumed by the test. Returns the parsed frame and the new `seen`
  // pointer so the next call skips what's already parsed.
  const readClientFrame = async (
    fake: ReturnType<typeof makeFakeDuplex>,
    seen: number,
  ): Promise<{ frame: ReturnType<typeof parseClientFrame>; seen: number }> => {
    while (true) {
      const written = fake.written().subarray(seen);
      const f = parseClientFrame(written);
      if (f) return { frame: f, seen: seen + f.consumed };
      await new Promise(r => setTimeout(r, 5));
    }
  };

  it('responds to a server ping with a pong of the same payload', async () => {
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    await upgrade;
    const handshakeBytes = fake.written().byteLength;
    fake.respond(buildServerFrame(0x9, enc('ping-payload')));
    const { frame } = await readClientFrame(fake, handshakeBytes);
    expect(frame!.opcode).toBe(0xa);
    expect(frame!.fin).toBe(true);
    expect(dec(frame!.payload)).toBe('ping-payload');
  });

  it('rejects a masked server-to-client frame', async () => {
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    const stream = await upgrade;
    // Build a binary frame that happens to claim MASK=1 with a 4-byte key.
    const payload = enc('hi');
    const out = new Uint8Array(2 + 4 + payload.byteLength);
    out[0] = 0x82;
    out[1] = 0x80 | payload.byteLength;
    out.set([0, 0, 0, 0], 2);
    out.set(payload, 6);
    fake.respond(out);
    const reader = stream.readable.getReader();
    await expect(reader.read()).rejects.toMatchObject({
      code: 'BAD_HEADERS',
    });
  });

  it('reassembles a fragmented binary message before surfacing to the consumer', async () => {
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    const stream = await upgrade;
    fake.respond(buildServerFrame(0x2, enc('hello '), false));
    fake.respond(buildServerFrame(0x0, enc('world'), true));
    const reader = stream.readable.getReader();
    const { value } = await reader.read();
    expect(dec(value!)).toBe('hello world');
    reader.releaseLock();
  });

  it('writes a payload above 64 KiB using the 64-bit form', async () => {
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    const stream = await upgrade;
    const writer = stream.writable.getWriter();
    const handshakeBytes = fake.written().byteLength;
    const payload = new Uint8Array(70_000);
    for (let i = 0; i < payload.byteLength; i++) payload[i] = i & 0xff;
    await writer.write(payload);
    const { frame } = await readClientFrame(fake, handshakeBytes);
    expect(frame!.payload.byteLength).toBe(70_000);
    expect(frame!.payload[0]).toBe(0);
    expect(frame!.payload[69_999]).toBe(69_999 & 0xff);
    // Spot-check a couple of mid-range bytes to confirm masking is sound.
    expect(frame!.payload[12345]).toBe(12345 & 0xff);
    writer.releaseLock();
  });

  it('ends the consumer readable and closes the transport writer after a server close frame', async () => {
    // Every server-initiated close releases the transport's write half;
    // without this teardown the underlying socket / userspace TLS stream
    // would stay locked under our frame writer until GC instead of being
    // released alongside the WS-level close.
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    const stream = await upgrade;
    fake.respond(buildServerFrame(0x8, new Uint8Array([0x03, 0xe8])));
    await fake.waitWritableClosed();
    expect((await stream.readable.getReader().read()).done).toBe(true);
  });

  it('byte-truncates the abort reason so the close frame stays inside the 125-byte control-frame cap', async () => {
    // RFC 6455 §5.5: control-frame payload MUST be ≤ 125 bytes (status code
    // + reason). A reason whose UTF-8 encoding exceeds 123 bytes — easy to
    // hit with multi-byte code points, where one JS char = 4 bytes — would
    // otherwise produce a malformed close frame our own receive parser
    // rejects.
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    const stream = await upgrade;
    const handshakeBytes = fake.written().byteLength;
    // 100 emoji → 400 UTF-8 bytes — well past the 123-byte reason cap,
    // and crucially each code point is 4 bytes, so a naive mid-byte slice
    // would split a UTF-8 sequence.
    const reason = '\u{1F4A9}'.repeat(100);
    const writer = stream.writable.getWriter();
    await writer.abort(reason).catch(() => {});
    writer.releaseLock();
    const { frame } = await readClientFrame(fake, handshakeBytes);
    expect(frame!.opcode).toBe(0x8);
    expect(frame!.payload.byteLength).toBeLessThanOrEqual(125);
    expect(frame!.payload[0]).toBe(0x03); // 1011 status code high byte
    expect(frame!.payload[1]).toBe(0xf3); // 1011 status code low byte
    // The truncated reason must still decode cleanly — the truncate helper
    // walks back from the cap to the nearest UTF-8 boundary, never splitting
    // a multi-byte sequence.
    const reasonBytes = frame!.payload.subarray(2);
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(reasonBytes)).not.toThrow();
  });

  it('rejects a single-frame payload that announces more than the 64 MiB cap before draining it', async () => {
    // A rogue server can announce a 64-bit payloadLen the runtime would have
    // to buffer in full before the post-decode size check fires. Reject the
    // frame on its header alone so the reader pump never reads the bytes.
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    const stream = await upgrade;
    // 65 MiB > 64 MiB cap. Build the 10-byte 64-bit length header only;
    // the test asserts rejection happens before any payload bytes are sent.
    const announced = 65 * 1024 * 1024;
    const hi = Math.floor(announced / 0x100000000);
    const lo = announced >>> 0;
    fake.respond(new Uint8Array([
      0x82, 127,
      (hi >> 24) & 0xff, (hi >> 16) & 0xff, (hi >> 8) & 0xff, hi & 0xff,
      (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff,
    ]));
    const reader = stream.readable.getReader();
    await expect(reader.read()).rejects.toMatchObject({
      code: 'WS_MESSAGE_TOO_LARGE',
    });
  });

  it('rejects a fragmented message whose accumulated size would exceed the cap', async () => {
    // Two non-final frames each just under the cap: the first fits, the
    // second pushes the running total over.
    const fake = makeFakeDuplex();
    const upgrade = wsUpgradeAndFrame(fake, { host: 'h', path: '/' });
    await completeHandshake(fake);
    const stream = await upgrade;
    const reader = stream.readable.getReader();
    const half = 40 * 1024 * 1024;
    fake.respond(buildServerFrame(0x2, new Uint8Array(half), false));
    fake.respond(buildServerFrame(0x0, new Uint8Array(half), true));
    await expect(reader.read()).rejects.toMatchObject({
      code: 'WS_MESSAGE_TOO_LARGE',
    });
  });
});

describe('wsConnectOnStream', () => {
  const completeConnectHandshake = async (
    fake: ReturnType<typeof makeFakeDuplex>,
    extraResponseHeaders: readonly string[] = [],
  ): Promise<ReturnType<typeof parseUpgradeRequest>> => {
    await new Promise(r => setTimeout(r, 0));
    const req = parseUpgradeRequest(fake.written());
    const key = req.headers.get('sec-websocket-key')!;
    fake.respond([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${buildAcceptHeader(key)}`,
      ...extraResponseHeaders,
      '',
      '',
    ].join('\r\n'));
    return req;
  };

  const readClientFrames = async (
    fake: ReturnType<typeof makeFakeDuplex>,
    startOffset: number,
    expectedCount: number,
  ): Promise<{ frames: NonNullable<ReturnType<typeof parseClientFrame>>[]; seen: number }> => {
    const frames: NonNullable<ReturnType<typeof parseClientFrame>>[] = [];
    let seen = startOffset;
    while (frames.length < expectedCount) {
      const f = parseClientFrame(fake.written().subarray(seen));
      if (f) {
        frames.push(f);
        seen += f.consumed;
        continue;
      }
      await new Promise(r => setTimeout(r, 5));
    }
    return { frames, seen };
  };

  it('completes 101 handshake with prefix, custom headers, and repeated response headers', async () => {
    const fake = makeFakeDuplex();
    const prefix = enc('PROXY-PREFIX:');
    const connecting = wsConnectOnStream(fake, {
      host: 'api.example.com',
      path: '/v1/responses?mode=ws',
      headers: [
        ['Authorization', 'Bearer sk-test'],
        ['OpenAI-Beta', 'responses_websockets=2026-02-06'],
      ],
      prefix,
    });
    await new Promise(r => setTimeout(r, 0));
    const rawWritten = fake.written();
    expect(dec(rawWritten.subarray(0, prefix.byteLength))).toBe('PROXY-PREFIX:');
    const req = parseUpgradeRequest(rawWritten.subarray(prefix.byteLength));
    expect(req.path).toBe('/v1/responses?mode=ws');
    expect(req.headers.get('host')).toBe('api.example.com');
    expect(req.headers.get('authorization')).toBe('Bearer sk-test');
    expect(req.headers.get('openai-beta')).toBe('responses_websockets=2026-02-06');

    const key = req.headers.get('sec-websocket-key')!;
    fake.respond([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${buildAcceptHeader(key)}`,
      'Set-Cookie: a=1',
      'Set-Cookie: b=2',
      'x-codex-turn-state: sticky-1',
      '',
      '',
    ].join('\r\n'));

    const conn = await connecting;
    expect(conn.isOpen).toBe(true);
    expect(conn.responseHeaders).toEqual([
      ['Upgrade', 'websocket'],
      ['Connection', 'Upgrade'],
      ['Sec-WebSocket-Accept', buildAcceptHeader(key)],
      ['Set-Cookie', 'a=1'],
      ['Set-Cookie', 'b=2'],
      ['x-codex-turn-state', 'sticky-1'],
    ]);
    await conn.close();
  });

  it('throws WebSocketUpgradeRejectedError capturing Content-Length, chunked, and unframed rejection bodies', async () => {
    const fakeCl = makeFakeDuplex();
    const pCl = wsConnectOnStream(fakeCl, { host: 'h', path: '/ws' });
    await new Promise(r => setTimeout(r, 0));
    fakeCl.respond('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 5\r\nContent-Length: 16\r\n\r\n{"error":');
    fakeCl.respond('"limit"}');
    const errCl = await pCl.catch((e: unknown) => e);
    expect(errCl).toBeInstanceOf(WebSocketUpgradeRejectedError);
    expect(errCl).toMatchObject({ status: 429, statusText: 'Too Many Requests' });
    expect(dec((errCl as WebSocketUpgradeRejectedError).body)).toBe('{"error":"limit"}'.slice(0, 16));
    expect((errCl as WebSocketUpgradeRejectedError).headers).toContainEqual(['Retry-After', '5']);

    const fakeChunked = makeFakeDuplex();
    const pChunked = wsConnectOnStream(fakeChunked, { host: 'h', path: '/ws' });
    await new Promise(r => setTimeout(r, 0));
    fakeChunked.respond('HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n');
    const errChunked = await pChunked.catch((e: unknown) => e);
    expect(errChunked).toBeInstanceOf(WebSocketUpgradeRejectedError);
    expect((errChunked as WebSocketUpgradeRejectedError).status).toBe(503);
    expect(dec((errChunked as WebSocketUpgradeRejectedError).body)).toBe('hello world');

    // Leave the keep-alive stream open to verify unframed rejections resolve immediately with already-buffered bytes.
    const fakeUnframed = makeFakeDuplex();
    const pUnframed = wsConnectOnStream(fakeUnframed, { host: 'h', path: '/ws' });
    await new Promise(r => setTimeout(r, 0));
    fakeUnframed.respond('HTTP/1.1 404 Not Found\r\nConnection: keep-alive\r\n\r\nnot-found');
    const errUnframed = await pUnframed.catch((e: unknown) => e);
    expect(errUnframed).toBeInstanceOf(WebSocketUpgradeRejectedError);
    expect((errUnframed as WebSocketUpgradeRejectedError).status).toBe(404);
    expect(dec((errUnframed as WebSocketUpgradeRejectedError).body)).toBe('not-found');
  });

  it('reassembles fragmented UTF-8 text and binary messages and sends both message kinds', async () => {
    const fake = makeFakeDuplex();
    const connecting = wsConnectOnStream(fake, { host: 'h', path: '/ws' });
    await completeConnectHandshake(fake);
    const conn = await connecting;
    const handshakeEnd = fake.written().byteLength;

    // Split a 4-byte UTF-8 emoji across two fragments (valid per RFC 6455 §5.6).
    const emojiBytes = enc('hi 🚀!');
    fake.respond(buildServerFrame(0x1, emojiBytes.subarray(0, 5), false));
    fake.respond(buildServerFrame(0x0, emojiBytes.subarray(5), true));
    fake.respond(buildServerFrame(0x2, new Uint8Array([1, 2, 3]), true));

    const reader = conn.readable.getReader();
    const m1 = await reader.read();
    const m2 = await reader.read();
    expect(m1.value).toEqual<WebSocketMessage>({ kind: 'text', text: 'hi 🚀!' });
    expect(m2.value).toEqual<WebSocketMessage>({ kind: 'binary', bytes: new Uint8Array([1, 2, 3]) });
    reader.releaseLock();

    await conn.sendText('hello');
    await conn.sendBinary(new Uint8Array([9, 8]));
    const { frames } = await readClientFrames(fake, handshakeEnd, 2);
    expect(frames[0]).toMatchObject({ opcode: 0x1, fin: true });
    expect(dec(frames[0]!.payload)).toBe('hello');
    expect(frames[1]).toMatchObject({ opcode: 0x2, fin: true });
    expect(Array.from(frames[1]!.payload)).toEqual([9, 8]);
    await conn.close();
  });

  it('streams ReplayableBody and large strings as bounded RFC 6455 fragments without trailing empty frames', async () => {
    const fragmentBytes = 256 * 1024;
    const fake = makeFakeDuplex();
    const connecting = wsConnectOnStream(fake, { host: 'h', path: '/ws' });
    await completeConnectHandshake(fake);
    const conn = await connecting;
    let seen = fake.written().byteLength;

    const firstHalf = 'a'.repeat(fragmentBytes);
    const secondHalf = 'b'.repeat(fragmentBytes);
    const bodyBytes = enc(`${firstHalf}${secondHalf}`);
    const replayable: ReplayableBody = {
      contentLength: bodyBytes.byteLength,
      open: () => new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bodyBytes.subarray(0, 100_000));
          c.enqueue(bodyBytes.subarray(100_000, 300_000));
          c.enqueue(bodyBytes.subarray(300_000));
          c.close();
        },
      }),
    };
    await conn.sendText(replayable);
    const streamed = await readClientFrames(fake, seen, 2);
    seen = streamed.seen;
    expect(streamed.frames.map(f => ({ opcode: f.opcode, fin: f.fin, text: dec(f.payload) }))).toEqual([
      { opcode: 0x1, fin: false, text: firstHalf },
      { opcode: 0x0, fin: true, text: secondHalf },
    ]);

    // String with surrogate pair (4-byte UTF-8) spanning the 256 KiB fragment boundary.
    const textWithEmoji = `${'a'.repeat(fragmentBytes - 2)}🚀gh`;
    await conn.sendText(textWithEmoji);
    const stringFrames = await readClientFrames(fake, seen, 2);
    expect(stringFrames.frames[0]!.opcode).toBe(0x1);
    expect(stringFrames.frames[0]!.fin).toBe(false);
    expect(stringFrames.frames[0]!.payload.byteLength).toBeLessThanOrEqual(fragmentBytes);
    expect(stringFrames.frames.at(-1)!.fin).toBe(true);
    const reassembled = new Uint8Array(
      stringFrames.frames.reduce((sum, f) => sum + f.payload.byteLength, 0),
    );
    let offset = 0;
    for (const f of stringFrames.frames) {
      reassembled.set(f.payload, offset);
      offset += f.payload.byteLength;
    }
    expect(dec(reassembled)).toBe(textWithEmoji);
    await conn.close();
  });

  it('interleaves server Ping→Pong mid-fragmented send without an active consumer reader', async () => {
    const fragmentBytes = 256 * 1024;
    const fake = makeFakeDuplex();
    const connecting = wsConnectOnStream(fake, { host: 'h', path: '/ws' });
    await completeConnectHandshake(fake);
    const conn = await connecting;
    let seen = fake.written().byteLength;

    const firstFragment = '1'.repeat(fragmentBytes);
    let pushSecondChunk!: () => void;
    const slowStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc(`${firstFragment}5`)); // Forces first 256 KiB FIN=0 fragment immediately.
        pushSecondChunk = () => {
          c.enqueue(enc('678'));
          c.close();
        };
      },
    });
    const sendPromise = conn.sendText(slowStream);
    const firstFrag = await readClientFrames(fake, seen, 1);
    seen = firstFrag.seen;
    expect(firstFrag.frames[0]).toMatchObject({ opcode: 0x1, fin: false });
    expect(dec(firstFrag.frames[0]!.payload)).toBe(firstFragment);

    fake.respond(buildServerFrame(0x9, enc('mid')));
    const midPong = await readClientFrames(fake, seen, 1);
    seen = midPong.seen;
    expect(midPong.frames[0]).toMatchObject({ opcode: 0xa, fin: true });
    expect(dec(midPong.frames[0]!.payload)).toBe('mid');

    pushSecondChunk();
    await sendPromise;
    const finalFrag = await readClientFrames(fake, seen, 1);
    expect(finalFrag.frames[0]).toMatchObject({ opcode: 0x0, fin: true });
    expect(dec(finalFrag.frames[0]!.payload)).toBe('5678');
    await conn.close();
  });

  it('fails fast with close code 1007 on invalid UTF-8 mid-frame before remaining bytes arrive per RFC 6455 §8.1', async () => {
    const fake = makeFakeDuplex();
    const connecting = wsConnectOnStream(fake, { host: 'h', path: '/ws' });
    await completeConnectHandshake(fake);
    const conn = await connecting;
    const handshakeEnd = fake.written().byteLength;

    // Announce a 10-byte single text frame, send only valid prefix + invalid 0xf4 0x90 (codepoint > U+10FFFF),
    // and never send the remaining 6 bytes — client must fail immediately without waiting for the rest.
    fake.respond(new Uint8Array([0x81, 10, 0x61, 0x62, 0xf4]));
    fake.respond(new Uint8Array([0x90]));
    await expect(conn.readable.getReader().read()).rejects.toMatchObject({
      name: 'HttpProtocolError',
      code: 'BAD_HEADERS',
    });
    const { frames } = await readClientFrames(fake, handshakeEnd, 1);
    expect(frames[0]!.opcode).toBe(0x8);
    expect((frames[0]!.payload[0]! << 8) | frames[0]!.payload[1]!).toBe(1007);
    expect(conn.closeInfo?.code).toBe(1007);
    expect(conn.isOpen).toBe(false);
  });

  it('rejects malformed Close payloads (1-byte, invalid status code, invalid UTF-8 reason) and emits wire Close(1002/1009) on protocol errors', async () => {
    const connectFake = async () => {
      const fake = makeFakeDuplex();
      const connecting = wsConnectOnStream(fake, { host: 'h', path: '/ws' });
      await completeConnectHandshake(fake);
      const conn = await connecting;
      return { fake, conn, handshakeEnd: fake.written().byteLength };
    };

    // 1-byte Close payload -> Close(1002).
    const oneByte = await connectFake();
    oneByte.fake.respond(buildServerFrame(0x8, new Uint8Array([0x03]), true));
    await expect(oneByte.conn.readable.getReader().read()).rejects.toMatchObject({ name: 'HttpProtocolError', code: 'BAD_HEADERS' });
    const f1 = (await readClientFrames(oneByte.fake, oneByte.handshakeEnd, 1)).frames[0]!;
    expect((f1.payload[0]! << 8) | f1.payload[1]!).toBe(1002);
    expect(await oneByte.conn.closed).toMatchObject({ code: 1002, wasClean: false });

    // Invalid wire Close status code 1005 -> Close(1002).
    const badCode = await connectFake();
    badCode.fake.respond(buildServerFrame(0x8, new Uint8Array([0x03, 0xed]), true));
    await expect(badCode.conn.readable.getReader().read()).rejects.toMatchObject({ name: 'HttpProtocolError', code: 'BAD_HEADERS' });
    const f2 = (await readClientFrames(badCode.fake, badCode.handshakeEnd, 1)).frames[0]!;
    expect((f2.payload[0]! << 8) | f2.payload[1]!).toBe(1002);
    expect(await badCode.conn.closed).toMatchObject({ code: 1002, wasClean: false });

    // Close frame with invalid UTF-8 reason -> Close(1007).
    const badReason = await connectFake();
    badReason.fake.respond(buildServerFrame(0x8, new Uint8Array([0x03, 0xe8, 0xff, 0xfe]), true));
    await expect(badReason.conn.readable.getReader().read()).rejects.toMatchObject({ name: 'HttpProtocolError', code: 'BAD_HEADERS' });
    const f3 = (await readClientFrames(badReason.fake, badReason.handshakeEnd, 1)).frames[0]!;
    expect((f3.payload[0]! << 8) | f3.payload[1]!).toBe(1007);
    expect(await badReason.conn.closed).toMatchObject({ code: 1007, wasClean: false });

    // Non-zero RSV bit -> wire Close(1002).
    const badRsv = await connectFake();
    badRsv.fake.respond(new Uint8Array([0xa1, 0x00]));
    await expect(badRsv.conn.readable.getReader().read()).rejects.toMatchObject({ name: 'HttpProtocolError', code: 'BAD_HEADERS' });
    const f4 = (await readClientFrames(badRsv.fake, badRsv.handshakeEnd, 1)).frames[0]!;
    expect((f4.payload[0]! << 8) | f4.payload[1]!).toBe(1002);
    expect(await badRsv.conn.closed).toMatchObject({ code: 1002, wasClean: false });

    // Oversized message header (> 64 MiB) -> wire Close(1009).
    const oversized = await connectFake();
    const hdr = new Uint8Array(10);
    hdr[0] = 0x82;
    hdr[1] = 127;
    new DataView(hdr.buffer).setBigUint64(2, BigInt(64 * 1024 * 1024 + 1));
    oversized.fake.respond(hdr);
    await expect(oversized.conn.readable.getReader().read()).rejects.toMatchObject({ name: 'HttpProtocolError', code: 'WS_MESSAGE_TOO_LARGE' });
    const f5 = (await readClientFrames(oversized.fake, oversized.handshakeEnd, 1)).frames[0]!;
    expect((f5.payload[0]! << 8) | f5.payload[1]!).toBe(1009);
    expect(await oversized.conn.closed).toMatchObject({ code: 1009, wasClean: false });
  });

  it('aborts the connection when sendText("") fails on the transport and coalesces concurrent close() calls', async () => {
    const createControllableTransport = () => {
      let failWrites = false;
      let blockNextWrite: Promise<void> | null = null;
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const wChunks: Uint8Array[] = [];
      const written = () => {
        const total = wChunks.reduce((n, c) => n + c.byteLength, 0);
        const out = new Uint8Array(total);
        let off = 0;
        for (const c of wChunks) { out.set(c, off); off += c.byteLength; }
        return out;
      };
      const duplex = {
        readable: new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } }),
        writable: new WritableStream<Uint8Array>({
          async write(chunk) {
            if (failWrites) throw new Error('write failed');
            wChunks.push(chunk);
            if (blockNextWrite !== null) {
              const gate = blockNextWrite;
              blockNextWrite = null;
              await gate;
            }
          },
        }),
      };
      const connect = async () => {
        const connecting = wsConnectOnStream(duplex, { host: 'h', path: '/ws' });
        while (wChunks.length === 0) await new Promise(r => setTimeout(r, 1));
        const key = parseUpgradeRequest(written()).headers.get('sec-websocket-key')!;
        ctrl.enqueue(enc([
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${buildAcceptHeader(key)}`,
          '',
          '',
        ].join('\r\n')));
        return await connecting;
      };
      return {
        connect,
        written,
        setFail: () => { failWrites = true; },
        blockNextWriteWith: (gate: Promise<void>) => { blockNextWrite = gate; },
      };
    };

    const coalescing = createControllableTransport();
    const conn = await coalescing.connect();
    const handshakeEnd = coalescing.written().byteLength;
    let releaseClose!: () => void;
    coalescing.blockNextWriteWith(new Promise<void>(resolve => { releaseClose = resolve; }));
    const c1 = conn.close(1000, 'bye');
    const c2 = conn.close(1000, 'second');
    await Promise.resolve();
    releaseClose();
    await Promise.all([c1, c2]);
    const closeFrames: NonNullable<ReturnType<typeof parseClientFrame>>[] = [];
    let offset = handshakeEnd;
    const tail = coalescing.written();
    while (offset < tail.byteLength) {
      const f = parseClientFrame(tail.subarray(offset));
      if (!f) break;
      closeFrames.push(f);
      offset += f.consumed;
    }
    expect(closeFrames.filter(f => f.opcode === 0x8)).toHaveLength(1);

    const failing = createControllableTransport();
    const failingConn = await failing.connect();
    failing.setFail();
    await expect(failingConn.sendText('')).rejects.toThrow('write failed');
    expect(failingConn.isOpen).toBe(false);
  });

  it('surfaces peer close code/reason and abnormal EOF (1006)', async () => {
    const fakeClean = makeFakeDuplex();
    const connClean = await (async () => {
      const p = wsConnectOnStream(fakeClean, { host: 'h', path: '/ws' });
      await completeConnectHandshake(fakeClean);
      return await p;
    })();
    const closePayload = new Uint8Array(2 + 6);
    closePayload[0] = (1008 >> 8) & 0xff;
    closePayload[1] = 1008 & 0xff;
    closePayload.set(enc('policy'), 2);
    fakeClean.respond(buildServerFrame(0x8, closePayload, true));
    const cleanInfo = await connClean.closed;
    expect(cleanInfo).toEqual({ code: 1008, reason: 'policy', wasClean: true });
    expect(connClean.closeInfo).toEqual(cleanInfo);
    expect(connClean.isOpen).toBe(false);

    const fakeEof = makeFakeDuplex();
    const connEof = await (async () => {
      const p = wsConnectOnStream(fakeEof, { host: 'h', path: '/ws' });
      await completeConnectHandshake(fakeEof);
      return await p;
    })();
    fakeEof.endResponse();
    const eofInfo = await connEof.closed;
    expect(eofInfo).toMatchObject({ code: 1006, wasClean: false });
    expect(connEof.isOpen).toBe(false);
  });

  it('tears down the socket when aborted after transmitting a FIN=0 fragment', async () => {
    const fake = makeFakeDuplex();
    const connecting = wsConnectOnStream(fake, { host: 'h', path: '/ws' });
    await completeConnectHandshake(fake);
    const conn = await connecting;
    const handshakeEnd = fake.written().byteLength;

    const ac = new AbortController();
    const slowStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc(`${'1'.repeat(256 * 1024)}5`)); // Emits first FIN=0 fragment, then waits.
      },
    });
    const sending = conn.sendText(slowStream, { signal: ac.signal });
    await readClientFrames(fake, handshakeEnd, 1);
    ac.abort(new DOMException('turn cancelled', 'AbortError'));
    await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
    expect(conn.isOpen).toBe(false);
    expect((await conn.closed).wasClean).toBe(false);
  });
});

describe('wrapNativeWebSocket', () => {
  const createFakeNativeSocket = () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const sent: (string | ArrayBuffer | ArrayBufferView)[] = [];
    const closedCalls: { code?: number; reason?: string }[] = [];
    let readyState = 1;

    const ws: NativeWebSocketLike = {
      get readyState() { return readyState; },
      send(data) { sent.push(data); },
      close(code?: number, reason?: string) {
        readyState = 3;
        closedCalls.push({ ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) });
      },
      addEventListener(type, listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener as (event: unknown) => void);
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener as (event: unknown) => void);
      },
    };
    const emit = (type: string, event: unknown): void => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    };
    return { ws, sent, closedCalls, emit };
  };

  it('bridges text/binary messages, ReplayableBody sends, close info, and UTF-8-safe abort reasons', async () => {
    const fake = createFakeNativeSocket();
    const conn = wrapNativeWebSocket(fake.ws, [['x-edge', 'cf']]);
    expect(conn.responseHeaders).toEqual([['x-edge', 'cf']]);
    expect(conn.isOpen).toBe(true);

    fake.emit('message', { data: '{"type":"response.created"}' });
    fake.emit('message', { data: new Uint8Array([4, 5]).buffer });
    const reader = conn.readable.getReader();
    expect((await reader.read()).value).toEqual({ kind: 'text', text: '{"type":"response.created"}' });
    expect((await reader.read()).value).toEqual({ kind: 'binary', bytes: new Uint8Array([4, 5]) });
    reader.releaseLock();

    const replayable: ReplayableBody = {
      contentLength: 9,
      open: () => new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc('{"a":'));
          c.enqueue(enc('true}'));
          c.close();
        },
      }),
    };
    await conn.sendText(replayable);
    await conn.sendBinary(new Uint8Array([7]));
    expect(fake.sent).toEqual(['{"a":true}', new Uint8Array([7])]);

    await conn.abort(new Error('\u{1F4A9}'.repeat(50)));
    await conn.abort(new Error('second abort'));
    expect(conn.isOpen).toBe(false);
    expect(conn.closeInfo?.code).toBe(1011);
    expect(fake.closedCalls).toHaveLength(1);
    expect(fake.closedCalls[0]!.code).toBe(1000);
    expect(enc(fake.closedCalls[0]!.reason!).byteLength).toBeLessThanOrEqual(123);
  });

  it('normalizes close() wire code/reason for WHATWG sockets and wsConnectViaFetch rejects reserved headers', async () => {
    const fake = createFakeNativeSocket();
    const conn = wrapNativeWebSocket(fake.ws, []);
    await conn.close(1011, '\u{1F4A9}'.repeat(50));
    expect(fake.closedCalls).toEqual([{
      code: 1000,
      reason: expect.any(String),
    }]);
    expect(enc(fake.closedCalls[0]!.reason!).byteLength).toBeLessThanOrEqual(123);

    await expect(wsConnectViaFetch(
      async () => { throw new Error('must not fetch'); },
      'https://api.example.com/ws',
      { headers: [['Upgrade', 'websocket']] },
    )).rejects.toMatchObject({ name: 'HttpProtocolError', code: 'BAD_HEADERS' });
  });

  it('propagates native close events to closed promise and readable EOF', async () => {
    const fake = createFakeNativeSocket();
    const conn = wrapNativeWebSocket(fake.ws, []);
    fake.emit('close', { code: 1001, reason: 'going away', wasClean: true });
    expect(await conn.closed).toEqual({ code: 1001, reason: 'going away', wasClean: true });
    expect((await conn.readable.getReader().read()).done).toBe(true);
    expect(conn.isOpen).toBe(false);
  });
});
