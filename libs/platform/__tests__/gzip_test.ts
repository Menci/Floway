import { expect, test } from 'vitest';

import { createGunzipTransform, createGzipTransform, gunzipBytes, gzipBytes } from '../src/gzip.ts';

const roundTrip = async (bytes: Uint8Array): Promise<Uint8Array> => await gunzipBytes(await gzipBytes(bytes));

test('gzipBytes round-trips a payload larger than one stream chunk', async () => {
  const original = new Uint8Array(1024 * 1024);
  // A repeating byte pattern rather than a constant fill, so the assertion
  // would catch a chunk that arrived out of order as well as one that was lost.
  for (let i = 0; i < original.length; i++) original[i] = (i * 31) & 0xff;
  const restored = await roundTrip(original);
  expect(restored.byteLength).toBe(original.byteLength);
  expect(restored.every((byte, index) => byte === original[index])).toBe(true);
});

test('gzipBytes accepts a view over a larger buffer', async () => {
  const backing = new Uint8Array(64);
  backing.fill(7);
  const view = backing.subarray(16, 48);
  expect([...await roundTrip(view)]).toEqual([...view]);
});

test('createGzipTransform and createGunzipTransform stream bytes end-to-end', async () => {
  const original = new TextEncoder().encode('streaming-gzip-round-trip-payload');
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(original.subarray(0, 10));
      controller.enqueue(original.subarray(10));
      controller.close();
    },
  });
  const restored = new Uint8Array(
    await new Response(source.pipeThrough(createGzipTransform()).pipeThrough(createGunzipTransform())).arrayBuffer(),
  );
  expect([...restored]).toEqual([...original]);
});
