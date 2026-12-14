// gzip helpers built on the web-standard compression streams, so the same code
// runs on both deployment targets.

// CompressionStream / DecompressionStream declare `BufferSource` on their
// writable side (narrower than `Uint8Array<ArrayBufferLike>` in lib.dom),
// while both Node and Workers accept any Uint8Array view directly without copy.
export const createGzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

export const createGunzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

// Assemble the source stream directly via `ReadableStream` to avoid
// `new Blob([bytes]).stream()`: in Node, `Blob` is a `BaseObject` rooted in
// the realm's `BaseObjectList`, and `Blob.prototype.stream()` retains its
// native backing buffer invisible to `heapUsed` (growing RSS).
// https://github.com/nodejs/node/issues/63574
// https://github.com/nodejs/node/issues/64105
const bytesStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

const collect = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

export const gzipBytes = async (bytes: Uint8Array): Promise<Uint8Array> =>
  await collect(bytesStream(bytes).pipeThrough(createGzipTransform()));

export const gunzipBytes = async (bytes: Uint8Array): Promise<Uint8Array> =>
  await collect(bytesStream(bytes).pipeThrough(createGunzipTransform()));
