import { test } from 'vitest';

import { ExecutionDO } from '../src/execution-do.ts';
import { assertEquals } from '@floway-dev/test-utils';

// Vitest has no workerd; stub the WebSocket and loopback export APIs used here.
class FakeWebSocket implements WebSocket {
  readonly readyState = 1 as const;
  binaryType: BinaryType = 'arraybuffer';
  bufferedAmount = 0;
  extensions = '';
  protocol = '';
  url = '';
  onclose = null;
  onerror = null;
  onmessage = null;
  onopen = null;
  CONNECTING = 0 as const;
  OPEN = 1 as const;
  CLOSING = 2 as const;
  CLOSED = 3 as const;

  readonly sent: string[] = [];
  closed: { code: number; reason: string } | null = null;

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    // Broadcast protocol payloads are text; reject binary test input loudly.
    if (typeof data !== 'string') throw new Error('FakeWebSocket.send: expected string payload');
    this.sent.push(data);
  }
  close(code = 1000, reason = ''): void { this.closed = { code, reason }; }
  accept(): void { /* noop */ }
  addEventListener(): void { /* noop */ }
  removeEventListener(): void { /* noop */ }
  dispatchEvent(): boolean { return true; }
}

class FakeState {
  readonly sockets: FakeWebSocket[] = [];
  acceptWebSocket(ws: WebSocket): void {
    this.sockets.push(ws as FakeWebSocket);
  }
  getWebSockets(): WebSocket[] {
    return this.sockets;
  }
  push(ws: FakeWebSocket): void {
    this.sockets.push(ws);
  }
}

test('ExecutionDO broadcast request sends the payload verbatim to every registered socket', async () => {
  const state = new FakeState();
  const ws1 = new FakeWebSocket();
  const ws2 = new FakeWebSocket();
  state.push(ws1);
  state.push(ws2);
  const actor = new ExecutionDO(state, {});

  const response = await actor.fetch(new Request('https://execution.do/broadcast', { method: 'POST', body: 'hello world' }));

  assertEquals(response.status, 204);
  assertEquals(ws1.sent.length, 1);
  assertEquals(ws1.sent[0], 'hello world');
  assertEquals(ws2.sent[0], 'hello world');
});

test('ExecutionDO returns 404 for unknown routes', async () => {
  const actor = new ExecutionDO(new FakeState(), {});
  const response = await actor.fetch(new Request('https://execution.do/unknown', { method: 'POST' }));
  assertEquals(response.status, 404);
});
