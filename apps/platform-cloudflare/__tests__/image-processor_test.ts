import { test } from 'vitest';

import { createCloudflareImageProcessor, type ImagesBinding } from '../src/image-processor.ts';
import type { ImageCacheStore, ImageDimensions } from '@floway-dev/platform';
import { initImageCacheStore } from '@floway-dev/platform';
import { assert, assertEquals } from '@floway-dev/test-utils';

const decode = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const PNG_1x1 = decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/wEAAAAASUVORK5CYII=');

const streamOf = (bytes: Uint8Array): ReadableStream =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

interface TransformCall {
  width?: number;
  height?: number;
  fit?: string;
}

const recordingImages = (
  result: Uint8Array,
  gate?: Promise<void>,
): { binding: ImagesBinding; transforms: TransformCall[]; outputs: { format: string; quality?: number }[] } => {
  const transforms: TransformCall[] = [];
  const outputs: { format: string; quality?: number }[] = [];
  const binding: ImagesBinding = {
    input() {
      const transformer = {
        transform(options: TransformCall) {
          transforms.push(options);
          return transformer;
        },
        async output(options: { format: string; quality?: number }) {
          outputs.push(options);
          if (gate) await gate;
          return { image: () => streamOf(result) };
        },
      };
      return transformer;
    },
  };
  return { binding, transforms, outputs };
};

const createMemoryStore = (): { store: Map<string, Uint8Array>; calls: { get: number; put: number }; cacheStore: ImageCacheStore } => {
  const store = new Map<string, Uint8Array>();
  const calls = { get: 0, put: 0 };
  const cacheStore: ImageCacheStore = {
    get(key) {
      calls.get += 1;
      return Promise.resolve(store.get(key) ?? null);
    },
    put(key, value) {
      calls.put += 1;
      store.set(key, value);
      return Promise.resolve();
    },
    sweepExpired() {
      return Promise.resolve();
    },
  };
  return { store, calls, cacheStore };
};

const fixedTarget: ImageDimensions = { width: 50, height: 40 };

test('compresses to WebP at the fixed quality, resizing to the resolved target, then caches', async () => {
  const { binding, transforms, outputs } = recordingImages(new Uint8Array([9, 9, 9]));
  const { store, calls, cacheStore } = createMemoryStore();
  initImageCacheStore(cacheStore);
  const processor = createCloudflareImageProcessor(binding);

  const output = await processor.compressToWebp(PNG_1x1, fixedTarget);

  assertEquals(transforms, [{ width: 50, height: 40, fit: 'scale-down' }]);
  assertEquals(outputs, [{ format: 'image/webp', quality: 82 }]);
  assertEquals([...output], [9, 9, 9]);
  assertEquals(store.size, 1);
  assert([...store.keys()][0].includes(':50x40:webp:q82'));
  assertEquals(calls.put, 1);
});

test('uses an explicit per-request cacheStore without calling getImageCacheStore and isolates concurrent processors', async () => {
  initImageCacheStore({
    get() {
      throw new Error('global image cache store must not be called');
    },
    put() {
      throw new Error('global image cache store must not be called');
    },
    sweepExpired() {
      return Promise.resolve();
    },
  });

  let releaseA!: () => void;
  let releaseB!: () => void;
  const gateA = new Promise<void>(resolve => { releaseA = resolve; });
  const gateB = new Promise<void>(resolve => { releaseB = resolve; });

  const imagesA = recordingImages(new Uint8Array([1, 2, 3]), gateA);
  const imagesB = recordingImages(new Uint8Array([4, 5, 6]), gateB);
  const storeA = createMemoryStore();
  const storeB = createMemoryStore();

  const processorA = createCloudflareImageProcessor(imagesA.binding, storeA.cacheStore);
  const processorB = createCloudflareImageProcessor(imagesB.binding, storeB.cacheStore);

  const pendingA = processorA.compressToWebp(PNG_1x1, fixedTarget);
  const pendingB = processorB.compressToWebp(PNG_1x1, fixedTarget);

  releaseB();
  const outB = await pendingB;
  releaseA();
  const outA = await pendingA;

  assertEquals([...outA], [1, 2, 3]);
  assertEquals([...outB], [4, 5, 6]);
  assertEquals(storeA.store.size, 1);
  assertEquals(storeB.store.size, 1);
  assertEquals(storeA.calls, { get: 1, put: 1 });
  assertEquals(storeB.calls, { get: 1, put: 1 });

  const cachedA = await processorA.compressToWebp(PNG_1x1, fixedTarget);
  const cachedB = await processorB.compressToWebp(PNG_1x1, fixedTarget);

  assertEquals([...cachedA], [1, 2, 3]);
  assertEquals([...cachedB], [4, 5, 6]);
  assertEquals(imagesA.outputs.length, 1);
  assertEquals(imagesB.outputs.length, 1);
  assertEquals(storeA.calls, { get: 2, put: 1 });
  assertEquals(storeB.calls, { get: 2, put: 1 });
});
