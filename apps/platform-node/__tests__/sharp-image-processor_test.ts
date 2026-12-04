import sharp from 'sharp';
import { test } from 'vitest';

import { createSharpImageProcessor } from '../src/sharp-image-processor.ts';
import type { ImageCacheStore } from '@floway-dev/platform';
import { initImageCacheStore } from '@floway-dev/platform';
import { assertEquals } from '@floway-dev/test-utils';

const generatePng = async (width: number, height: number): Promise<Uint8Array> => {
  const buffer = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 100, b: 50 },
    },
  }).png().toBuffer();
  return new Uint8Array(buffer);
};

const createMemoryStore = (): { store: Map<string, Uint8Array>; cacheStore: ImageCacheStore } => {
  const store = new Map<string, Uint8Array>();
  const cacheStore: ImageCacheStore = {
    get(key) {
      return Promise.resolve(store.get(key) ?? null);
    },
    put(key, value) {
      store.set(key, value);
      return Promise.resolve();
    },
    sweepExpired() {
      return Promise.resolve();
    },
  };
  return { store, cacheStore };
};

test('compressToWebp resizes to target dimensions', async () => {
  const { cacheStore } = createMemoryStore();
  initImageCacheStore(cacheStore);
  const processor = createSharpImageProcessor();
  const source = await generatePng(200, 100);
  const out = await processor.compressToWebp(source, { width: 50, height: 50 });
  const meta = await sharp(out).metadata();
  // fit:'inside' preserves aspect ratio: 200x100 → 50x25.
  assertEquals(meta.width, 50);
  assertEquals(meta.height, 25);
});

test('uses an explicit cacheStore without reading the global store', async () => {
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
  const { store, cacheStore } = createMemoryStore();
  const processor = createSharpImageProcessor(cacheStore);
  const source = await generatePng(100, 100);

  const first = await processor.compressToWebp(source, { width: 40, height: 40 });
  const second = await processor.compressToWebp(source, { width: 40, height: 40 });

  assertEquals(store.size, 1);
  assertEquals([...second], [...first]);
});
