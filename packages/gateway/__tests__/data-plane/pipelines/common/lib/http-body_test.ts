import { describe, expect, it } from 'vitest';

import { serializeBufferedHttpResponseBody } from '../../../../../src/data-plane/pipelines/common/lib/http-response.ts';

const textDecoder = new TextDecoder();

describe('serializeBufferedHttpResponseBody', () => {
  it('serializes none, json, and text buffered HTTP response bodies', () => {
    expect(serializeBufferedHttpResponseBody({ kind: 'none' })).toBeNull();
    expect(textDecoder.decode(serializeBufferedHttpResponseBody({ kind: 'json', value: { ok: 1 } })!)).toBe('{"ok":1}');
    expect(textDecoder.decode(serializeBufferedHttpResponseBody({ kind: 'text', text: 'plain' })!)).toBe('plain');
  });
});
