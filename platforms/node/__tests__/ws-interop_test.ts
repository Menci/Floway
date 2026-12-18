import http from 'node:http';

import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { nodeSocketDial } from '../src/socket-dial.ts';
import {
  WebSocketUpgradeRejectedError,
  wsConnectOnStream,
  type DuplexStream,
  type ReplayableBody,
  type WebSocketMessage,
} from '@floway-dev/http';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

// Deterministic xorshift32 PRNG so randomized TCP chunking stays 100% reproducible in CI.
const createPrng = (seed: number) => {
  let state = seed >>> 0;
  return (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
};

// Re-slices every incoming TCP chunk into random 1..maxSlice bytes so
// `wsConnectOnStream` exercises arbitrary mid-header, mid-length, and
// mid-UTF-8-codepoint splits over a real loopback socket.
const wrapRandomChunkedReadable = (
  source: ReadableStream<Uint8Array>,
  seed: number,
  maxSlice = 7,
): ReadableStream<Uint8Array> => {
  const nextRand = createPrng(seed);
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const size = 1 + (nextRand() % maxSlice);
        const end = Math.min(value.byteLength, offset + size);
        controller.enqueue(value.slice(offset, end));
        offset = end;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
};

const readMessage = async (reader: ReadableStreamDefaultReader<WebSocketMessage>): Promise<WebSocketMessage> => {
  const step = await reader.read();
  if (step.done) throw new Error('unexpected WebSocket EOF before expected message');
  return step.value;
};

describe('wsConnectOnStream <-> ws.WebSocketServer loopback TCP interop', () => {
  it('round-trips boundary text/binary payloads, multi-byte UTF-8, and ReplayableBody across randomized 1-7 byte TCP splits', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
    await new Promise<void>(resolve => wss.once('listening', resolve));
    const address = wss.address();
    if (!address || typeof address === 'string') throw new Error('WebSocketServer has no address');

    const receivedPongs: string[] = [];
    wss.on('connection', ws => {
      ws.on('pong', data => {
        receivedPongs.push(data.toString('utf8'));
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          ws.send(data, { binary: true });
        } else {
          ws.send(data.toString('utf8'), { binary: false });
        }
      });
    });

    const sock = await nodeSocketDial.connect('127.0.0.1', address.port);
    const transport: DuplexStream = {
      readable: wrapRandomChunkedReadable(sock.readable, 0x5f3759df, 7),
      writable: sock.writable,
    };

    try {
      const conn = await wsConnectOnStream(transport, {
        host: `127.0.0.1:${address.port}`,
        path: '/echo?interop=1',
        headers: [['X-Custom-Token', 'tok-123']],
      });
      const reader = conn.readable.getReader();

      // RFC 6455 payload length boundaries (0, 125, 126, 65535, 65536) plus
      // outbound 256 KiB fragment boundaries with 4-byte UTF-8 codepoints.
      const textSamples: readonly string[] = [
        '',
        'a'.repeat(125),
        'b'.repeat(126),
        'c'.repeat(65_535),
        'd'.repeat(65_536),
        `${'中🚀'.repeat(40_000)}tail`,
      ];

      for (const sample of textSamples) {
        await conn.sendText(sample);
        const echoed = await readMessage(reader);
        expect(echoed).toEqual({ kind: 'text', text: sample });
      }

      // Stream a ReplayableBody spanning multiple 256 KiB outbound fragments
      // while the server sends interleaved Pings mid-transfer.
      const largeUtf8 = enc(`${'流式UTF8🚀'.repeat(30_000)}end`);
      const replayable: ReplayableBody = {
        contentLength: largeUtf8.byteLength,
        open: () => new ReadableStream<Uint8Array>({
          start(c) {
            const step = 17_777;
            for (let off = 0; off < largeUtf8.byteLength; off += step) {
              c.enqueue(largeUtf8.subarray(off, Math.min(largeUtf8.byteLength, off + step)));
            }
            c.close();
          },
        }),
      };

      const serverClient = [...wss.clients][0]!;
      serverClient.ping('ping-mid-1');
      serverClient.ping('ping-mid-2');
      await conn.sendText(replayable);
      const largeEcho = await readMessage(reader);
      expect(largeEcho.kind).toBe('text');
      if (largeEcho.kind === 'text') {
        expect(largeEcho.text).toBe(new TextDecoder().decode(largeUtf8));
      }

      // Binary payloads across 0, 125, 126, 65536 bytes.
      const rand = createPrng(0x12345678);
      for (const size of [0, 125, 126, 65_536]) {
        const bytes = new Uint8Array(size);
        for (let i = 0; i < size; i++) bytes[i] = rand() & 0xff;
        await conn.sendBinary(bytes);
        const echoed = await readMessage(reader);
        expect(echoed.kind).toBe('binary');
        if (echoed.kind === 'binary') {
          expect(echoed.bytes).toEqual(bytes);
        }
      }

      // Concurrent sends serialize cleanly without interleaving data frames.
      const concurrent = ['first-turn', 'second-turn', 'third-turn'];
      await Promise.all(concurrent.map(msg => conn.sendText(msg)));
      const concurrentOut: string[] = [];
      for (const _expected of concurrent) {
        const echoed = await readMessage(reader);
        expect(echoed.kind).toBe('text');
        if (echoed.kind === 'text') concurrentOut.push(echoed.text);
      }
      expect(concurrentOut).toEqual(concurrent);

      await conn.close(1000, 'interop done');
      expect((await reader.read()).done).toBe(true);
      reader.releaseLock();
      expect(await conn.closed).toEqual({ code: 1000, reason: 'interop done', wasClean: true });
      expect(receivedPongs).toEqual(['ping-mid-1', 'ping-mid-2']);
    } finally {
      await sock.close();
      await new Promise<void>(resolve => wss.close(() => resolve()));
    }
  });

  it('surfaces non-101 HTTP rejections with status, headers, and JSON body over real TCP', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(429, 'Too Many Requests', {
        'content-type': 'application/json',
        'retry-after': '17',
      });
      res.end(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'slow down' } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP server has no address');

    const sock = await nodeSocketDial.connect('127.0.0.1', address.port);
    try {
      const err = await wsConnectOnStream(sock, {
        host: `127.0.0.1:${address.port}`,
        path: '/v1/responses',
      }).catch(e => e);

      expect(err).toBeInstanceOf(WebSocketUpgradeRejectedError);
      const rejected = err as WebSocketUpgradeRejectedError;
      expect(rejected.status).toBe(429);
      expect(rejected.headers.find(([k]) => k.toLowerCase() === 'retry-after')?.[1]).toBe('17');
      expect(JSON.parse(new TextDecoder().decode(rejected.body))).toEqual({
        error: { code: 'rate_limit_exceeded', message: 'slow down' },
      });
    } finally {
      await sock.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
