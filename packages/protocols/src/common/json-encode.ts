import { stringifyChunked } from '@discoveryjs/json-ext';

const textEncoder = new TextEncoder();

export function* jsonByteChunks(value: unknown): Generator<Uint8Array> {
  for (const chunk of stringifyChunked(value)) {
    yield textEncoder.encode(chunk);
  }
}

export const encodeJsonBody = (value: unknown): Uint8Array => {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (const chunk of jsonByteChunks(value)) {
    if (chunk.byteLength === 0) continue;
    chunks.push(chunk);
    totalLength += chunk.byteLength;
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};
