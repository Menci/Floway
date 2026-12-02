import { expect, test } from 'vitest';

import { iterateReadableStream } from '../src/channel-broker.ts';

test('iterateReadableStream releases its reader after every pending read observes an error', async () => {
  let controller!: ReadableStreamDefaultController<string>;
  const stream = new ReadableStream<string>({
    start: value => { controller = value; },
  });
  const iter = iterateReadableStream(stream)[Symbol.asyncIterator]();
  const first = iter.next();
  const second = iter.next();
  const error = new Error('terminal');

  controller.error(error);

  const results = await Promise.allSettled([first, second]);
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect((results[0] as PromiseRejectedResult).reason).toEqual(error);
  expect((results[1] as PromiseRejectedResult).reason).toEqual(error);
  expect(stream.locked).toEqual(false);
  expect(await iter.return?.('terminal')).toEqual({ done: true, value: 'terminal' });
  expect(stream.locked).toEqual(false);
});

test('iterateReadableStream releases its reader before pending cancellation finishes', async () => {
  let cancelReason: unknown;
  let resolveCancellation!: () => void;
  const cancellation = new Promise<void>(resolve => { resolveCancellation = resolve; });
  const stream = new ReadableStream<string>({
    cancel: reason => {
      cancelReason = reason;
      return cancellation;
    },
  });
  const iter = iterateReadableStream(stream)[Symbol.asyncIterator]();
  const pendingRead = iter.next();

  const returned = iter.return?.('subscriber done')!;
  let returnSettled = false;
  void returned.then(() => { returnSettled = true; });
  expect((await pendingRead).done).toEqual(true);
  await Promise.resolve();

  expect(cancelReason).toEqual('subscriber done');
  expect(stream.locked).toEqual(false);
  expect(returnSettled).toEqual(false);

  resolveCancellation();
  expect(await returned).toEqual({ done: true, value: 'subscriber done' });
  expect(await iter.return?.('already done')).toEqual({ done: true, value: 'already done' });
});

test('iterateReadableStream propagates one cancellation rejection to concurrent returns', async () => {
  let cancelReason: unknown;
  let rejectCancellation!: (error: unknown) => void;
  const error = new Error('cancel failed');
  const stream = new ReadableStream<string>({
    cancel: reason => {
      cancelReason = reason;
      return new Promise<void>((_resolve, reject) => { rejectCancellation = reject; });
    },
  });
  const iter = iterateReadableStream(stream)[Symbol.asyncIterator]();

  const first = iter.return?.('first')!;
  const second = iter.return?.('second')!;

  expect(cancelReason).toEqual('first');
  expect(stream.locked).toEqual(false);
  rejectCancellation(error);

  const results = await Promise.allSettled([first, second]);
  expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect((results[0] as PromiseRejectedResult).reason).toEqual(error);
  expect((results[1] as PromiseRejectedResult).reason).toEqual(error);
});
