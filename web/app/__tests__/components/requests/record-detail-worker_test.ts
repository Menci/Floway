import { describe, expect, it, vi } from 'vitest';

import { flowaySessionHeader } from '../../../src/auth/session';
import { redactHeaderValue } from '../../../src/components/requests/header-redact';
import {
  createRecordDetailEngine,
  recordCacheKey,
} from '../../../src/components/requests/record-detail-engine';
import {
  attachRecordDetailWorker,
  type RecordDetailWorkerRequest,
  type RecordDetailWorkerResponse,
  type RecordDetailWorkerScope,
} from '../../../src/components/requests/record-detail.worker';
import type { DumpRecord } from '@floway-dev/gateway-contracts';

const SECRET = 'Bearer sk-worker-secret-1234567890';

const makeStreamRecord = (id: string): DumpRecord => ({
  meta: {
    id,
    method: 'POST',
    path: '/v1/chat/completions',
    startedAt: 0,
    completedAt: 1000,
    status: 200,
    upstream: { id: 'up_1', name: 'OpenAI', kind: 'custom', hue: 120 },
    model: 'gpt-5',
    inputTokens: 10,
    outputTokens: 5,
    requestBytes: 128,
    responseBytes: 256,
    durationMs: 1000,
    error: null,
  },
  request: {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: [['authorization', SECRET], ['content-type', 'application/json']],
    body: { encoding: 'utf8', data: '{"messages":[{"role":"user","content":"hello"}]}' },
  },
  response: {
    status: 200,
    headers: [['content-type', 'text/event-stream']],
    body: {
      type: 'stream',
      events: [
        {
          ts: 12,
          frame: {
            type: 'event',
            event: {
              id: 'chatcmpl-1',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'gpt-5',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'world' }, finish_reason: 'stop' }],
            },
          },
        },
        { ts: 25, frame: { type: 'done' } },
      ],
    },
  },
});

const createTestHarness = (fetchImpl: typeof fetch, maxCachedRecords = 3) => {
  const posted: Array<{ message: RecordDetailWorkerResponse; transfer?: Transferable[] }> = [];
  const scope: RecordDetailWorkerScope = {
    onmessage: null,
    postMessage: (message, transfer) => {
      posted.push(transfer === undefined ? { message } : { message, transfer });
    },
  };
  const engine = createRecordDetailEngine({ fetchImpl, maxCachedRecords });
  attachRecordDetailWorker(scope, engine);

  const send = (request: RecordDetailWorkerRequest) => {
    scope.onmessage?.({ data: request } as MessageEvent<RecordDetailWorkerRequest>);
  };
  const waitForResponse = async (id: number) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const match = posted.find(item => item.message.id === id);
      if (match !== undefined) return match;
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    throw new Error(`Timed out waiting for worker response #${id}`);
  };

  return { posted, send, waitForResponse };
};

describe('request detail worker protocol', () => {
  it('fetches, parses, collects streams, formats views, renders events, and exports redacted JSON via transferable ArrayBuffer', async () => {
    const seenHeaders: Array<string | null> = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders.push(new Headers(init?.headers).get(flowaySessionHeader));
      return Response.json(makeStreamRecord('rec-stream'));
    });

    const { send, waitForResponse } = createTestHarness(fetchMock);
    const cacheKey = recordCacheKey('key-1', 'rec-stream');

    send({
      id: 1,
      type: 'load',
      params: { keyId: 'key-1', recordId: 'rec-stream', origin: 'http://localhost', token: 'tok-123' },
    });
    const loaded = await waitForResponse(1);
    expect(loaded.message.type).toBe('load');
    if (loaded.message.type !== 'load' || !loaded.message.result.ok) throw new Error('expected ok load');
    expect(seenHeaders).toEqual(['tok-123']);
    expect(loaded.message.result.summary.meta.id).toBe('rec-stream');
    expect(loaded.message.result.summary.response.streamEventCount).toBe(2);
    expect(loaded.message.result.initialView.isJson).toBe(true);
    expect(loaded.message.result.initialView.text).toContain('"content": "world"');

    // Re-loading a cached record serves from worker memory without re-fetching.
    send({
      id: 2,
      type: 'load',
      params: { keyId: 'key-1', recordId: 'rec-stream', origin: 'http://localhost', token: 'tok-123' },
    });
    await waitForResponse(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // On-demand request body formatting runs inside the worker.
    send({ id: 3, type: 'renderView', cacheKey, source: 'request', index: 0, view: 'collected' });
    const reqView = await waitForResponse(3);
    expect(reqView.message.type).toBe('renderView');
    if (reqView.message.type !== 'renderView') throw new Error('expected renderView');
    expect(reqView.message.result.isJson).toBe(true);
    expect(reqView.message.result.text).toContain('"content": "hello"');

    // On-demand stream event rendering returns formatted events and raw copy text.
    send({ id: 4, type: 'renderEvents', cacheKey, source: 'response', index: 0 });
    const eventsResp = await waitForResponse(4);
    expect(eventsResp.message.type).toBe('renderEvents');
    if (eventsResp.message.type !== 'renderEvents') throw new Error('expected renderEvents');
    expect(eventsResp.message.result.events).toHaveLength(2);
    expect(eventsResp.message.result.copyText).toContain('[DONE]');

    // Export transfers the serialized JSON buffer zero-copy with credentials redacted.
    send({ id: 5, type: 'export', cacheKey });
    const exported = await waitForResponse(5);
    expect(exported.message.type).toBe('export');
    if (exported.message.type !== 'export') throw new Error('expected export');
    expect(exported.transfer).toEqual([exported.message.result.bytes]);
    expect(exported.message.result.filename).toBe('floway-requests-rec-stream.json');
    const json = JSON.parse(new TextDecoder().decode(exported.message.result.bytes)) as {
      records: DumpRecord[];
    };
    expect(json.records[0]!.request.headers[0]![1]).toBe(redactHeaderValue(SECRET));
  });

  it('aborts in-flight fetch on cancel and propagates HTTP 401 status cleanly', async () => {
    let aborted = false;
    let resolveSlow!: (response: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path.endsWith('/slow')) {
        init?.signal?.addEventListener('abort', () => { aborted = true; });
        return new Promise<Response>(resolve => { resolveSlow = resolve; });
      }
      return Promise.resolve(Response.json({ error: 'Unauthorized' }, { status: 401 }));
    });

    const { posted, send, waitForResponse } = createTestHarness(fetchMock);
    send({
      id: 10,
      type: 'load',
      params: { keyId: 'key-1', recordId: 'slow', origin: 'http://localhost', token: 'tok' },
    });
    send({ id: 10, type: 'cancel' });
    expect(aborted).toBe(true);
    resolveSlow(Response.json(makeStreamRecord('slow')));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(posted.some(item => item.message.id === 10)).toBe(false);

    send({
      id: 11,
      type: 'load',
      params: { keyId: 'key-1', recordId: 'unauth', origin: 'http://localhost', token: 'tok' },
    });
    const unauth = await waitForResponse(11);
    expect(unauth.message).toEqual({
      id: 11,
      type: 'load',
      result: { ok: false, status: 401, error: 'Unauthorized' },
    });
  });

  it('evicts the least recently used cached record once the LRU limit is exceeded', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const id = new URL(String(input), 'http://localhost').pathname.split('/').pop()!;
      return Response.json(makeStreamRecord(id));
    });
    const { send, waitForResponse } = createTestHarness(fetchMock, 2);

    for (const [id, recordId] of [[1, 'r1'], [2, 'r2'], [3, 'r3']] as const) {
      send({
        id,
        type: 'load',
        params: { keyId: 'k', recordId, origin: 'http://localhost', token: null },
      });
      await waitForResponse(id);
    }

    // r1 was evicted when r3 was loaded, so requesting r1 again fetches it fresh.
    send({
      id: 4,
      type: 'load',
      params: { keyId: 'k', recordId: 'r1', origin: 'http://localhost', token: null },
    });
    await waitForResponse(4);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
