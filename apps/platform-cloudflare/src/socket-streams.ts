import { isCloudflareNetworkFailure } from './network-failure.ts';
import { HttpTransportError } from '@floway-dev/http';

const identify = (cause: unknown): unknown => isCloudflareNetworkFailure(cause) ? new HttpTransportError(cause) : cause;

export const cloudflareSocketReadable = (source: ReadableStream<Uint8Array>) => {
  const reader = source.getReader();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let finished = false;
  let reading = false;
  let released = false;
  const releaseLock = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const fail = (cause: unknown): void => {
    if (finished) return;
    finished = true;
    controller.error(cause);
  };
  void reader.closed.then(
    () => {
      if (finished || reading) return;
      finished = true;
      try { controller.close(); } catch { /* already closed/errored */ }
      releaseLock();
    },
    (cause: unknown) => {
      if (finished) return;
      fail(identify(cause));
      // Workerd refuses releaseLock() while a read() is pending; pull() releases
      // once its awaited read settles.
      if (!reading) releaseLock();
    },
  );
  const readable = new ReadableStream<Uint8Array>({
    start(output) { controller = output; },
    async pull() {
      reading = true;
      try {
        const item = await reader.read();
        if (finished) return;
        if (item.done) {
          finished = true;
          controller.close();
          releaseLock();
        } else {
          controller.enqueue(item.value);
        }
      } catch (cause) {
        if (finished) return;
        fail(identify(cause));
      } finally {
        reading = false;
        if (finished) releaseLock();
      }
    },
    async cancel(reason) {
      finished = true;
      try { await reader.cancel(reason); } finally { releaseLock(); }
    },
  }, { highWaterMark: 0 });

  return {
    readable,
    async abort(reason: Error) {
      if (finished) {
        if (!reading) releaseLock();
        return;
      }
      fail(reason);
      // Workerd requires pending reads to settle before the lock can be released.
      try { await reader.cancel(reason); } finally { releaseLock(); }
    },
    async close() {
      if (!finished) {
        finished = true;
        try { controller.close(); } catch { /* already closed/errored */ }
      }
      if (released) return;
      try { await reader.cancel(); } catch { /* socket may already have errored or closed */ } finally { releaseLock(); }
    },
  };
};

export const cloudflareSocketWritable = (source: WritableStream<Uint8Array>) => {
  const writer = source.getWriter();
  let controller!: WritableStreamDefaultController;
  let stopped: ((cause: unknown) => void) | undefined;
  let failure: { cause: unknown } | undefined;
  let finished = false;
  let released = false;
  const releaseLock = (): void => {
    if (released) return;
    released = true;
    writer.releaseLock();
  };
  const fail = (cause: unknown): void => {
    if (finished) return;
    finished = true;
    failure = { cause };
    stopped?.(cause);
    controller.error(cause);
    releaseLock();
  };
  void writer.closed.then(
    () => {
      finished = true;
      releaseLock();
    },
    (cause: unknown) => fail(identify(cause)),
  );
  const finish = async (operation: Promise<void>): Promise<void> => {
    try { await operation; } finally {
      finished = true;
      releaseLock();
    }
  };
  const writable = new WritableStream<Uint8Array>({
    start(output) { controller = output; },
    async write(chunk) {
      const interruption = new Promise<never>((_, reject) => { stopped = reject; });
      const write = writer.write(chunk);
      try {
        await Promise.race([write, interruption]);
      } catch (cause) {
        if (finished) throw failure !== undefined ? failure.cause : identify(cause);
        const error = identify(cause);
        fail(error);
        throw error;
      } finally {
        stopped = undefined;
      }
    },
    close: () => finish(writer.close()),
    abort: reason => finish(writer.abort(reason)),
  });
  return {
    writable,
    abort: fail,
    close() {
      finished = true;
      releaseLock();
    },
  };
};
