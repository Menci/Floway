import { afterEach, expect, test, vi } from 'vitest';

import { cloudflareFetch } from '../src/fetch.ts';
import { sendHttpRequest } from '@floway-dev/http';

afterEach(() => vi.unstubAllGlobals());

test('pipes a replayable body through Workers fixed-length framing', async () => {
  let observedContentLength: number | undefined;
  let observedPayload: string | undefined;
  let observed: RequestInit | undefined;
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<ArrayBufferView, Uint8Array> {
    constructor(contentLength: number) {
      super();
      observedContentLength = contentLength;
    }
  });
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    observed = init;
    observedPayload = await new Response(init?.body).text();
    return new Response('ok');
  }));

  await cloudflareFetch('https://example.com', {
    method: 'POST',
    body: { contentLength: 7, open: () => new Blob(['payload']).stream() },
  });

  expect(observedContentLength).toBe(7);
  expect(observedPayload).toBe('payload');
  expect((observed as RequestInit & { duplex?: string }).duplex).toBeUndefined();
});

test('returns an early response when the upstream stops consuming the upload', async () => {
  const stopped = new Error('upstream stopped reading');
  const cancel = vi.fn();
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<ArrayBufferView, Uint8Array> {
    constructor(_contentLength: number) {
      super();
    }
  });
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel(stopped);
    return new Response('too large', { status: 413 });
  }));

  const response = await cloudflareFetch('https://example.com', {
    method: 'POST',
    body: {
      contentLength: 2,
      open: () => new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          controller.enqueue(new Uint8Array([2]));
        },
        cancel,
      }),
    },
  });

  expect(response.status).toBe(413);
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(stopped));
});

test('tags Workers network failures and preserves an upload-origin error with the same shape', async () => {
  const native = Object.assign(new Error('Network connection lost.'), { retryable: true });
  const remoteFailure = Object.assign(new Error('TLS handshake failed'), { remote: true });
  vi.stubGlobal('fetch', vi.fn()
    .mockRejectedValueOnce(native)
    .mockRejectedValueOnce(remoteFailure));
  await expect(cloudflareFetch('https://example.com', {})).rejects.toMatchObject({ name: 'HttpTransportError', cause: native });
  await expect(cloudflareFetch('https://example.com', {})).rejects.toMatchObject({ name: 'HttpTransportError', cause: remoteFailure });

  const bug = Object.assign(new Error('Network connection lost.'), { retryable: true });
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(bug); } });
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    await (init.body as ReadableStream<Uint8Array>).getReader().read();
    throw new Error('unreachable');
  }));
  await expect(cloudflareFetch('https://example.com', { method: 'POST', body })).rejects.toBe(bug);
});

test('does not lock, open, or pull the upload source when URL protocol or signal fails pre-fetch', async () => {
  const pull = vi.fn();
  const source = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
  const open = vi.fn(() => source);
  await expect(cloudflareFetch('ftp://example.com', { method: 'POST', body: source })).rejects.toBeInstanceOf(TypeError);
  await expect(cloudflareFetch('ftp://example.com', { method: 'POST', body: { contentLength: 4, open } })).rejects.toBeInstanceOf(TypeError);
  expect(source.locked).toBe(false);
  expect(pull).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();

  const controller = new AbortController();
  const reason = new Error('pre-aborted');
  controller.abort(reason);
  await expect(cloudflareFetch('https://example.com', { method: 'POST', body: source, signal: controller.signal })).rejects.toBe(reason);
  await expect(cloudflareFetch('https://example.com', { method: 'POST', body: { contentLength: 4, open }, signal: controller.signal })).rejects.toBe(reason);
  expect(source.locked).toBe(false);
  expect(pull).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

test('surfaces a late upload failure after early headers without misclassifying it as transport', async () => {
  const uploadBug = new Error('upload stream exploded');
  let uploadReader!: ReadableStreamDefaultReader<Uint8Array>;
  let responseController!: ReadableStreamDefaultController<Uint8Array>;
  const uploadSource = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    pull() {
      throw uploadBug;
    },
  });
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    uploadReader = (init.body as ReadableStream<Uint8Array>).getReader();
    await uploadReader.read();
    init.signal?.addEventListener('abort', () => {
      // Simulate workerd tearing down response.body with Network connection lost.
      responseController.error(Object.assign(new Error('Network connection lost.'), { retryable: true }));
    });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { responseController = controller; },
    }));
  }));

  const response = await cloudflareFetch('https://example.com', { method: 'POST', body: uploadSource });
  const bodyReader = response.body!.getReader();
  const bodyRead = bodyReader.read().catch((cause: unknown) => cause);
  await uploadReader.read().catch(() => {});
  const bodyError = await bodyRead;
  expect(() => response.classifyBodyFailure?.(bodyError)).toThrow(uploadBug);

  // When driven through sendHttpRequest, restoreAbort throws uploadBug as a panic
  // rather than classifying it as a transport error.
  const uploadBug2 = new Error('late upload bug');
  let uploadReader2!: ReadableStreamDefaultReader<Uint8Array>;
  let responseController2!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    uploadReader2 = (init.body as ReadableStream<Uint8Array>).getReader();
    await uploadReader2.read();
    init.signal?.addEventListener('abort', () => {
      responseController2.error(Object.assign(new Error('Network connection lost.'), { retryable: true }));
    });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { responseController2 = controller; },
    }));
  }));
  const res2 = await sendHttpRequest(
    (url, init) => cloudflareFetch(url, {
      ...init,
      body: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array([1])); },
        pull() { throw uploadBug2; },
      }),
    }),
    { url: 'https://example.com', method: 'POST', headers: [], body: null },
    new AbortController().signal,
  );
  if (!res2.ok || res2.value.body === null) throw new Error('expected streaming response');
  const nextItem = res2.value.body.next();
  await uploadReader2.read().catch(() => {});
  await expect(nextItem).rejects.toBe(uploadBug2);
});

test('cancels a late-resolving Response body when upload failure wins the race (including same-turn settlement)', async () => {
  const uploadBug = new Error('upload boom');
  const responseCancel = vi.fn();
  const deferredFetch = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    void (init.body as ReadableStream<Uint8Array>).getReader().read().catch(() => {});
    return await deferredFetch.promise;
  }));

  const source = new ReadableStream<Uint8Array>({
    pull() { throw uploadBug; },
  });
  await expect(cloudflareFetch('https://example.com', { method: 'POST', body: source })).rejects.toBe(uploadBug);

  deferredFetch.resolve(new Response(new ReadableStream<Uint8Array>({ cancel: responseCancel })));
  await vi.waitFor(() => expect(responseCancel).toHaveBeenCalledTimes(1));

  // Same-turn race: upload fails and fetch resolves synchronously in the same turn.
  const sameTurnCancel = vi.fn();
  const sameTurnBug = new Error('same-turn upload boom');
  vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
    await (init.body as ReadableStream<Uint8Array>).getReader().read().catch(() => {});
    return new Response(new ReadableStream<Uint8Array>({ cancel: sameTurnCancel }));
  }));
  const sameTurnSource = new ReadableStream<Uint8Array>({
    pull() { throw sameTurnBug; },
  });
  await expect(cloudflareFetch('https://example.com', { method: 'POST', body: sameTurnSource })).rejects.toBe(sameTurnBug);
  await vi.waitFor(() => expect(sameTurnCancel).toHaveBeenCalledTimes(1));
});

test('cancels and unlocks FixedLengthStream upload source when fetch rejects before consuming body', async () => {
  const cancel = vi.fn();
  const fetchError = new TypeError('Request with GET/HEAD method cannot have body');
  vi.stubGlobal('FixedLengthStream', class extends TransformStream<ArrayBufferView, Uint8Array> {
    constructor(_contentLength: number) { super(); }
  });
  vi.stubGlobal('fetch', vi.fn(async () => { throw fetchError; }));
  const source = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1, 2])); },
    cancel,
  });
  await expect(cloudflareFetch('https://example.com', {
    method: 'GET',
    body: { contentLength: 2, open: () => source },
  })).rejects.toBe(fetchError);
  await vi.waitFor(() => {
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(source.locked).toBe(false);
  });
});

test('reports tagged body loss through the original Response after a later abort', async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const nativeResponse = new Response(new ReadableStream({ start(controller) { source = controller; } }));
  vi.stubGlobal('fetch', vi.fn(async () => nativeResponse));
  const caller = new AbortController();
  const response = await cloudflareFetch('https://example.com', { signal: caller.signal });
  expect(response).toBe(nativeResponse);
  const reader = response.body!.getReader();
  const failure = Object.assign(new Error('Network connection lost.'), { retryable: true });
  source.error(failure);
  await expect(reader.closed).rejects.toBe(failure);
  const reason = new Error('late cancellation');
  caller.abort(reason);
  await expect(reader.read()).rejects.toBe(failure);
  expect(response.classifyBodyFailure?.(failure)).toEqual({ kind: 'transport', cause: failure });
  expect(response.classifyBodyFailure?.(reason)).toBeUndefined();
});
