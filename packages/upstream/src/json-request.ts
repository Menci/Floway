import { stringifyChunked } from '@discoveryjs/json-ext';

const textEncoder = new TextEncoder();

// Uses native JSON.stringify so JSON.rawJSON number tokens serialize verbatim.
export const encodeJsonBody = (value: unknown): Uint8Array => {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError('Value cannot be serialized as JSON');
  }
  return textEncoder.encode(serialized);
};

export function* jsonByteChunks(value: unknown): Generator<Uint8Array> {
  for (const chunk of stringifyChunked(value)) {
    yield textEncoder.encode(chunk);
  }
}
