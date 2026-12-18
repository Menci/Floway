import { gzipBytes } from './gzip.ts';

export type HttpContentEncoder = (bytes: Uint8Array) => Promise<Uint8Array>;

/** Runtime codecs supplementing the portable gzip/deflate response encoders. */
export type HttpContentEncoders = ReadonlyMap<string, HttpContentEncoder>;

// Assemble the source stream directly via `ReadableStream` to avoid
// `new Blob([bytes]).stream()`: in Node, `Blob` is a `BaseObject` rooted in
// the realm's `BaseObjectList`, and `Blob.prototype.stream()` retains its
// native backing buffer invisible to `heapUsed`.
// https://github.com/nodejs/node/issues/63574
// https://github.com/nodejs/node/issues/64105
const deflateBytes = async (bytes: Uint8Array): Promise<Uint8Array> => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const transform = new CompressionStream('deflate') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
  return new Uint8Array(await new Response(source.pipeThrough(transform)).arrayBuffer());
};

const PORTABLE_HTTP_CONTENT_ENCODERS: HttpContentEncoders = new Map([
  ['gzip', gzipBytes],
  ['deflate', deflateBytes],
]);

type EncodedResponseFactory = (bytes: Uint8Array<ArrayBuffer>, init: ResponseInit) => Response;
const defaultEncodedResponse: EncodedResponseFactory = (bytes, init) => new Response(bytes, init);

let contentEncoders: HttpContentEncoders = PORTABLE_HTTP_CONTENT_ENCODERS;
let encodedResponseFactory = defaultEncodedResponse;

export const initHttpContentEncoders = (
  encoders: HttpContentEncoders,
  createResponse: EncodedResponseFactory = defaultEncodedResponse,
): void => {
  contentEncoders = new Map([...PORTABLE_HTTP_CONTENT_ENCODERS, ...encoders]);
  encodedResponseFactory = createResponse;
};

export const getHttpContentEncoders = (): HttpContentEncoders => contentEncoders;

/** Send already encoded bytes without applying the declared content coding again. */
export const createEncodedResponse: EncodedResponseFactory = (bytes, init) => encodedResponseFactory(bytes, init);
