// gzip helpers built on the web-standard compression streams, so the same code
// runs on both deployment targets.
//
// The source stream is assembled by hand rather than taken from
// `new Blob([bytes]).stream()`: a Blob is a Node `BaseObject` registered in the
// realm's `BaseObjectList`, which is a GC root, and `Blob.prototype.stream()`
// leaves the source buffer attached to it. Nothing ever collects it, and
// because the bytes are native the retention is invisible in `heapUsed` — a
// gateway storing OpenAI Responses payloads leaked one full copy of every payload it
// compressed, and only RSS showed it. Feeding the transform from a plain
// `ReadableStream` keeps the pipeline identical and allocates no Blob.
// https://github.com/nodejs/node/issues/63574
// https://github.com/nodejs/node/issues/64105
//
// CompressionStream / DecompressionStream declare `BufferSource` on their
// writable side (narrower than `Uint8Array<ArrayBufferLike>` in lib.dom),
// while both Node and Workers accept any Uint8Array view directly without copy.
export const createGzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

export const createGunzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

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
