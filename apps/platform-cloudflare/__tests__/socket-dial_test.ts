import { connect } from 'cloudflare:sockets';
import { afterEach, expect, it, vi } from 'vitest';

import { cloudflareSocketDial } from '../src/socket-dial.ts';
import { HttpTransportError } from '@floway-dev/http';

const failedSocket = (cause: Error): ReturnType<typeof connect> => ({
  opened: Promise.reject(cause),
  closed: Promise.reject(cause),
  readable: new ReadableStream<Uint8Array>(),
  writable: new WritableStream<Uint8Array>(),
  close: vi.fn(async () => {}),
});

const rejectedConnect = async (): Promise<Error> => {
  const error: unknown = await cloudflareSocketDial.connect('example.com', 443).then(
    () => undefined,
    error => error,
  );
  if (!(error instanceof Error)) throw new Error('expected connect to reject with an Error');
  return error;
};

afterEach(() => vi.mocked(connect).mockReset());

it.each([
  'proxy request failed, cannot connect to the specified address',
  'proxy request failed, cannot connect to the specified address. It looks like you might be trying to connect to a HTTP-based service — consider using fetch instead',
])('tags a workerd CONNECT rejection from socket.opened: %s', async message => {
  const cause = new Error(message);
  vi.mocked(connect).mockReturnValue(failedSocket(cause));

  const error = await rejectedConnect();

  expect(error).toBeInstanceOf(HttpTransportError);
  expect(error.cause).toBe(cause);
  expect(cloudflareSocketDial.shouldConnectErrorFallbackToFetch?.(error)).toBe(true);
});

it('wraps non-CONNECT socket.opened errors as HttpTransportError without fetch fallback and preserves synchronous connect errors', async () => {
  const tlsCause = new Error('TLS handshake failed');
  vi.mocked(connect).mockReturnValueOnce(failedSocket(tlsCause));
  const openedError = await rejectedConnect();
  expect(openedError).toBeInstanceOf(HttpTransportError);
  expect(openedError.cause).toBe(tlsCause);
  expect(cloudflareSocketDial.shouldConnectErrorFallbackToFetch?.(openedError)).toBe(false);

  const connectCause = new Error('connection attempt failed');
  vi.mocked(connect).mockReturnValueOnce(failedSocket(connectCause));
  const connectError = await rejectedConnect();
  expect(connectError).toBeInstanceOf(HttpTransportError);
  expect(connectError.cause).toBe(connectCause);
  expect(cloudflareSocketDial.shouldConnectErrorFallbackToFetch?.(connectError)).toBe(false);

  const synchronousError = new Error('proxy request failed, cannot connect to the specified address');
  vi.mocked(connect).mockImplementationOnce(() => { throw synchronousError; });
  const thrown = await rejectedConnect();
  expect(thrown).toBe(synchronousError);
  expect(cloudflareSocketDial.shouldConnectErrorFallbackToFetch?.(thrown)).toBe(false);
});

const openedSocket = () => {
  const closed = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const socket: ReturnType<typeof connect> = {
    opened: Promise.resolve(),
    closed: closed.promise,
    readable: new ReadableStream<Uint8Array>({ start(controller) { source = controller; } }),
    writable: new WritableStream<Uint8Array>({
      write() { writing.resolve(); return write.promise; },
    }),
    close: vi.fn(async () => { write.resolve(); closed.resolve(); }),
  };
  vi.mocked(connect).mockReturnValueOnce(socket);
  return { source, writing, socket };
};

it.each(['before', 'pending', 'between'] as const)('reports the original socket abort cause %s reading', async phase => {
  const { source, writing, socket } = openedSocket();
  const caller = new AbortController();
  const reason = new Error('caller cancelled');
  const connection = await cloudflareSocketDial.connect('example.com', 443, { signal: caller.signal });
  const reader = connection.readable.getReader();
  const writer = connection.writable.getWriter();
  const write = expect(writer.write(new Uint8Array([0]))).rejects.toBe(reason);
  await writing.promise;
  if (phase === 'between') {
    source.enqueue(new Uint8Array([1]));
    expect(await reader.read()).toEqual({ value: new Uint8Array([1]), done: false });
  }
  const pending = phase === 'pending' ? reader.read() : undefined;
  caller.abort(reason);
  await expect(pending ?? reader.read()).rejects.toBe(reason);
  await write;
  await connection.close();
  expect(socket.close).toHaveBeenCalledOnce();
  expect(socket.readable.locked).toBe(false);
  expect(socket.writable.locked).toBe(false);
});

it('preserves a native socket error that landed before the caller abort and releases reader lock cleanly during pending read', async () => {
  const { source, socket } = openedSocket();
  const caller = new AbortController();
  const connection = await cloudflareSocketDial.connect('example.com', 443, { signal: caller.signal });
  const reader = connection.readable.getReader();
  const pending = reader.read().catch((cause: unknown) => cause);
  const nativeFailure = Object.assign(new Error('Network connection lost.'), { retryable: true });
  source.error(nativeFailure);
  caller.abort(new Error('late cancellation'));
  const failure = await pending;
  expect(failure).toBeInstanceOf(HttpTransportError);
  expect((failure as HttpTransportError).cause).toBe(nativeFailure);
  reader.releaseLock();
  await connection.close();
  expect(socket.readable.locked).toBe(false);
  expect(socket.writable.locked).toBe(false);
});

it('awaits abort teardown when close() runs right after abort', async () => {
  const { socket } = openedSocket();
  const caller = new AbortController();
  const connection = await cloudflareSocketDial.connect('example.com', 443, { signal: caller.signal });
  caller.abort(new Error('cancelled'));
  await connection.close();
  expect(socket.readable.locked).toBe(false);
  expect(socket.writable.locked).toBe(false);
});

it('leaves underlying streams unlocked on failed socket.opened and clean non-aborted close()', async () => {
  const failed = failedSocket(new Error('connection attempt failed'));
  vi.mocked(connect).mockReturnValueOnce(failed);
  await rejectedConnect();
  expect(failed.readable.locked).toBe(false);
  expect(failed.writable.locked).toBe(false);

  const { socket } = openedSocket();
  const connection = await cloudflareSocketDial.connect('example.com', 443);
  await connection.close();
  expect(socket.readable.locked).toBe(false);
  expect(socket.writable.locked).toBe(false);
});

it('wraps Cloudflare network failures from socket.writable.write in HttpTransportError', async () => {
  const nativeFailure = Object.assign(new Error('Network connection lost.'), { retryable: true });
  const socket: ReturnType<typeof connect> = {
    opened: Promise.resolve(),
    closed: Promise.resolve(),
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>({
      write() { return Promise.reject(nativeFailure); },
    }),
    close: vi.fn(async () => {}),
  };
  vi.mocked(connect).mockReturnValueOnce(socket);

  const connection = await cloudflareSocketDial.connect('example.com', 443);
  const writer = connection.writable.getWriter();
  const error = await writer.write(new Uint8Array([1])).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(HttpTransportError);
  expect((error as HttpTransportError).cause).toBe(nativeFailure);
  writer.releaseLock();
  await connection.close();
});

it('delivers the final chunk and EOF on clean peer close without hanging', async () => {
  const { source, socket } = openedSocket();
  const connection = await cloudflareSocketDial.connect('example.com', 443);
  source.enqueue(new Uint8Array([1, 2, 3]));
  source.close();

  const reader = connection.readable.getReader();
  await expect(reader.read()).resolves.toEqual({ done: false, value: new Uint8Array([1, 2, 3]) });
  await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  reader.releaseLock();
  expect(socket.readable.locked).toBe(false);
  await connection.close();
});

it('completes immediately on empty peer EOF before the first read', async () => {
  const { source, socket } = openedSocket();
  const connection = await cloudflareSocketDial.connect('example.com', 443);
  source.close();
  await Promise.resolve();

  const reader = connection.readable.getReader();
  await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  reader.releaseLock();
  expect(socket.readable.locked).toBe(false);
  await connection.close();
});
