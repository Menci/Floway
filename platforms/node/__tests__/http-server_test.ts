import net from 'node:net';

import type { ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';

import { createNodeHttpServer, upgradeNodeWebSocket } from '../src/http-server.ts';

interface RawHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const formatRawRequest = (lines: readonly string[], body = ''): string =>
  `${lines.join('\r\n')}\r\n\r\n${body}`;

class RawHttpSocketClient {
  private readonly socket: net.Socket;
  private buffer = Buffer.alloc(0);
  private ended = false;
  private error: Error | null = null;
  private notify: (() => void) | null = null;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', chunk => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      this.buffer = Buffer.concat([this.buffer, bytes]);
      this.wake();
    });
    socket.on('end', () => {
      this.ended = true;
      this.wake();
    });
    socket.on('error', err => {
      this.error = err;
      this.wake();
    });
  }

  private wake(): void {
    const fn = this.notify;
    this.notify = null;
    fn?.();
  }

  private waitForData(): Promise<void> {
    if (this.error !== null) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.notify = () => {
        if (this.error !== null) reject(this.error);
        else resolve();
      };
    });
  }

  async send(rawRequest: string): Promise<RawHttpResponse> {
    this.socket.write(rawRequest);

    let headerEnd = this.buffer.indexOf('\r\n\r\n');
    while (headerEnd === -1) {
      if (this.ended) throw new Error(`Socket ended before response headers: ${this.buffer.toString('utf8')}`);
      await this.waitForData();
      headerEnd = this.buffer.indexOf('\r\n\r\n');
    }

    const headText = this.buffer.subarray(0, headerEnd).toString('latin1');
    this.buffer = this.buffer.subarray(headerEnd + 4);

    const [statusLine, ...headerLines] = headText.split('\r\n');
    const statusMatch = /^HTTP\/1\.1 (\d{3})\b/.exec(statusLine ?? '');
    if (statusMatch === null) throw new Error(`Unexpected status line: ${statusLine}`);
    const status = Number(statusMatch[1]);

    const headers: Record<string, string> = {};
    for (const line of headerLines) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }

    if (status === 101) {
      return { status, headers, body: '' };
    }

    const contentLengthHeader = headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const expectedBytes = Number(contentLengthHeader);
      while (this.buffer.byteLength < expectedBytes) {
        if (this.ended) throw new Error(`Socket ended after ${this.buffer.byteLength}/${expectedBytes} body bytes`);
        await this.waitForData();
      }
      const body = this.buffer.subarray(0, expectedBytes).toString('utf8');
      this.buffer = this.buffer.subarray(expectedBytes);
      return { status, headers, body };
    }

    while (!this.ended) {
      await this.waitForData();
    }
    const body = this.buffer.toString('utf8');
    this.buffer = Buffer.alloc(0);
    return { status, headers, body };
  }

  close(): void {
    this.socket.destroy();
  }
}

const openServers: ServerType[] = [];
const openSockets: RawHttpSocketClient[] = [];

const startTestServer = async (app: Hono): Promise<{ readonly port: number }> => {
  const server = createNodeHttpServer({ fetch: app.fetch, hostname: '127.0.0.1' });
  openServers.push(server);
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address info');
  return { port: address.port };
};

const connectRaw = async (port: number): Promise<RawHttpSocketClient> => {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => resolve(sock));
    sock.once('error', reject);
  });
  const client = new RawHttpSocketClient(socket);
  openSockets.push(client);
  return client;
};

const createEchoApp = (): Hono => {
  const app = new Hono();
  app.get('/v1/models', c => c.json({ ok: true, upgrade: c.req.header('upgrade') ?? null }));
  app.post('/v1/responses', async c => {
    const body = await c.req.json();
    return c.json({ method: 'POST', echoed: body, upgrade: c.req.header('upgrade') ?? null });
  });
  app.get('/v1/responses', c => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'Expected Upgrade: websocket' }, { status: 426 });
    }
    if (c.req.header('authorization') === 'Bearer invalid') {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return upgradeNodeWebSocket(c, {
      onMessage: (event, ws) => {
        ws.send(`echo:${String(event.data)}`);
      },
      onClose: () => {},
      onError: () => {},
    });
  });
  return app;
};

afterEach(async () => {
  for (const client of openSockets.splice(0)) {
    client.close();
  }
  await Promise.all(openServers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve());
  })));
});

test('ignores Upgrade: h2c on GET, fixed-length POST, chunked POST, and keep-alive reuse', async () => {
  const { port } = await startTestServer(createEchoApp());

  const getClient = await connectRaw(port);
  const getRes = await getClient.send(formatRawRequest([
    'GET /v1/models HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade, HTTP2-Settings',
    'Upgrade: h2c',
    'HTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA',
  ]));
  expect(getRes.status).toBe(200);
  expect(JSON.parse(getRes.body)).toEqual({ ok: true, upgrade: 'h2c' });

  const postBody = JSON.stringify({ input: 'from-ktor' });
  const postRes1 = await getClient.send(formatRawRequest([
    'POST /v1/responses HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade, HTTP2-Settings',
    'Upgrade: h2c',
    'HTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(postBody)}`,
  ], postBody));
  expect(postRes1.status).toBe(200);
  expect(JSON.parse(postRes1.body)).toEqual({
    method: 'POST',
    echoed: { input: 'from-ktor' },
    upgrade: 'h2c',
  });

  const followUpBody = JSON.stringify({ input: 'keep-alive-second' });
  const postRes2 = await getClient.send(formatRawRequest([
    'POST /v1/responses HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(followUpBody)}`,
  ], followUpBody));
  expect(postRes2.status).toBe(200);
  expect(JSON.parse(postRes2.body)).toEqual({
    method: 'POST',
    echoed: { input: 'keep-alive-second' },
    upgrade: null,
  });

  const chunkedClient = await connectRaw(port);
  const chunkPayload = JSON.stringify({ input: 'chunked-h2c' });
  const chunkedRes = await chunkedClient.send(formatRawRequest([
    'POST /v1/responses HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade, HTTP2-Settings',
    'Upgrade: h2c',
    'HTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA',
    'Content-Type: application/json',
    'Transfer-Encoding: chunked',
  ], `${Buffer.byteLength(chunkPayload).toString(16)}\r\n${chunkPayload}\r\n0\r\n\r\n`));
  expect(chunkedRes.status).toBe(200);
  expect(JSON.parse(chunkedRes.body)).toEqual({
    method: 'POST',
    echoed: { input: 'chunked-h2c' },
    upgrade: 'h2c',
  });
});

test('serves non-GET requests with Upgrade: websocket through the HTTP pipeline', async () => {
  const { port } = await startTestServer(createEchoApp());
  const client = await connectRaw(port);
  const body = JSON.stringify({ input: 'post-with-ws-upgrade' });

  const res = await client.send(formatRawRequest([
    'POST /v1/responses HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
  ], body));
  expect(res.status).toBe(200);
  expect(JSON.parse(res.body)).toEqual({
    method: 'POST',
    echoed: { input: 'post-with-ws-upgrade' },
    upgrade: 'websocket',
  });
});

test('routes GET WebSocket endpoints receiving Upgrade: h2c to the HTTP 426 handler', async () => {
  const { port } = await startTestServer(createEchoApp());
  const client = await connectRaw(port);

  const res = await client.send(formatRawRequest([
    'GET /v1/responses HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade, HTTP2-Settings',
    'Upgrade: h2c',
    'HTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA',
  ]));
  expect(res.status).toBe(426);
  expect(JSON.parse(res.body)).toEqual({ error: 'Expected Upgrade: websocket' });
});

test('completes GET WebSocket upgrades including mixed-case Upgrade and surfaces rejected handshakes', async () => {
  const { port } = await startTestServer(createEchoApp());

  const reply = await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`);
    ws.on('open', () => ws.send('ping'));
    ws.on('message', data => {
      ws.close();
      resolve(typeof data === 'string' ? data : Buffer.from(data as Buffer).toString('utf8'));
    });
    ws.on('error', reject);
  });
  expect(reply).toBe('echo:ping');

  const mixedCaseClient = await connectRaw(port);
  const mixedCaseRes = await mixedCaseClient.send(formatRawRequest([
    'GET /v1/responses HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade',
    'Upgrade: WebSocket',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
  ]));
  expect(mixedCaseRes.status).toBe(101);
  expect(mixedCaseRes.headers.upgrade?.toLowerCase()).toBe('websocket');

  const rejectedClient = await connectRaw(port);
  const rejectedRes = await rejectedClient.send(formatRawRequest([
    'GET /v1/responses HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Authorization: Bearer invalid',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
  ]));
  expect(rejectedRes.status).toBe(401);
});
