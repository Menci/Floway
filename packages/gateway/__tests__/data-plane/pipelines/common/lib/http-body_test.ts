import { describe, expect, it } from 'vitest';

import { serializeBufferedHttpResponseBody } from '../../../../../src/data-plane/pipelines/common/lib/http-response.ts';

const textDecoder = new TextDecoder();

describe('serializeBufferedHttpResponseBody', () => {
  it('serializes none, json, text, and raw bytes buffered HTTP response bodies losslessly', () => {
    expect(serializeBufferedHttpResponseBody({ kind: 'none' })).toBeNull();
    expect(textDecoder.decode(serializeBufferedHttpResponseBody({ kind: 'json', value: { ok: 1 } })!)).toBe('{"ok":1}');
    expect(textDecoder.decode(serializeBufferedHttpResponseBody({ kind: 'text', text: 'plain' })!)).toBe('plain');
    const rawInvalidUtf8 = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x41]);
    expect(serializeBufferedHttpResponseBody({ kind: 'bytes', bytes: rawInvalidUtf8 })).toEqual(rawInvalidUtf8);
  });
});
