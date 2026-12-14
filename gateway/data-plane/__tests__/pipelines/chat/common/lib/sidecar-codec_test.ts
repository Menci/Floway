import { decode, encode, Tag } from 'cbor-x';
import { describe, expect, it, vi } from 'vitest';

import { createSidecarCodecFactory, encodeCBORValue, SidecarDomain } from '../../../../../src/pipelines/chat/common/lib/sidecar-codec.ts';
import { decodeForgivingBase64, decodeHex, encodeBase64, encodeBase64url } from '@floway-dev/protocols/common';
import { SidecarTaggedValue } from '@floway-dev/translate';

const secret = '11'.repeat(32);
const secondSecret = '22'.repeat(32);
const otherSecret = '33'.repeat(32);
const factory = createSidecarCodecFactory(secret);
const textEncoder = new TextEncoder();
const rawJSON = JSON as typeof JSON & {
  isRawJSON: (value: unknown) => boolean;
  rawJSON: (text: string) => {
    readonly rawJSON: string;
  };
};
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value))
    throw new TypeError('Expected an object');
  return value;
};
const deriveWebCryptoSidecarHmacKey = async (serverSecret: string): Promise<CryptoKey> => {
  const root = await crypto.subtle.importKey('raw', new Uint8Array(decodeHex(serverSecret)), 'HKDF', false, ['deriveKey']);
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: textEncoder.encode('floway:server-secret:v1'),
      info: textEncoder.encode('floway:server-secret:subkey:v1:sidecar'),
    },
    root,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
};
const sign = async (data: Uint8Array): Promise<string> => {
  const key = await deriveWebCryptoSidecarHmacKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, Uint8Array.from(data)));
  return encodeBase64(new Uint8Array([...signature, ...data]));
};
describe('signed CBOR sidecars', () => {
  it('matches an independent CBOR, WebCrypto HKDF-SHA256 subkey, and HMAC-SHA256 wire vector', async () => {
    const payload = new Uint8Array([1, 2, 3]);
    const data = new Uint8Array([
      0xb9, 0, 2, 0x66, 0x64, 0x6f, 0x6d, 0x61, 0x69, 0x6e, 0,
      0x67, 0x70, 0x61, 0x79, 0x6c, 0x6f, 0x61, 0x64, 0x43, 1, 2, 3,
    ]);
    const key = await deriveWebCryptoSidecarHmacKey(secret);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
    const expected = encodeBase64(new Uint8Array([...signature, ...data]));
    const encoded = await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode(payload);
    expect(encoded).toBe(expected);
    expect(decodeForgivingBase64(encoded).subarray(0, 32)).toEqual(signature);
    expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(expected)).toEqual(payload);

    // Neither the UTF-8 hex string nor decoded raw root serverSecret bytes are accepted directly as the HMAC key.
    for (const rawBytes of [textEncoder.encode(secret), new Uint8Array(decodeHex(secret))]) {
      const rawRootKey = await crypto.subtle.importKey('raw', rawBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const rawRootSig = new Uint8Array(await crypto.subtle.sign('HMAC', rawRootKey, data));
      expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(encodeBase64(new Uint8Array([...rawRootSig, ...data])))).toBeUndefined();
    }
    expect(() => createSidecarCodecFactory('not-hex')).toThrow(TypeError);
  });
  it('isolates concurrent encodes across shared buffer allocations and signing keys', async () => {
    const codecs = [createSidecarCodecFactory(secret), createSidecarCodecFactory(secondSecret)];
    const payloads = Array.from({ length: 32 }, (_, index) => ({ index, text: `Payload ${index}. `.repeat(900 + index * 10) }));
    const encoded = await Promise.all(payloads.map((payload, index) => codecs[index % 2].codecFor(SidecarDomain.TranslatedAssistantTurn).encode(payload)));
    await Promise.all(encoded.map(async (value, index) => {
      expect(decodeForgivingBase64(value).byteLength).toBeGreaterThan(8192);
      expect(await codecs[index % 2].codecFor(SidecarDomain.TranslatedAssistantTurn).decode(value)).toEqual(payloads[index]);
      expect(await codecs[(index + 1) % 2].codecFor(SidecarDomain.TranslatedAssistantTurn).decode(value)).toBeUndefined();
    }));
  });
  it('rejects malformed authenticated content only for the matching domain', async () => {
    // @ts-expect-error The public encoder excludes undefined payloads.
    await expect(factory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode(undefined)).rejects.toThrow();
    await expect(factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await sign(encode({ domain: 0, payload: undefined })))).rejects.toThrow();
    expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await sign(encode({ domain: 1, payload: undefined })))).toBeUndefined();
    await expect(factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await sign(new Uint8Array([24])))).rejects.toThrow();
    await expect(factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await sign(encode({ source: 'old', payload: 'value' })))).rejects.toThrow();
    await expect(factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await sign(encode({ domain: 0 })))).rejects.toThrow();
  });
  it('authenticates the expected kind before restoring payload tags', async () => {
    const payload = new Tag(42, 65539);
    expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await sign(encode({ domain: 1, payload })))).toBeUndefined();
    await expect(factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await sign(encode({ domain: 0, payload })))).rejects.toThrow();
  });
  it('gives concurrent matching callers independently owned payloads', async () => {
    const codecs = createSidecarCodecFactory(secret);
    const owner = codecs.codecFor(SidecarDomain.TranslatedAssistantTurn);
    const other = codecs.codecFor(Number(1));
    const payload = { nested: { value: 'original' } };
    const encoded = await owner.encode(payload);
    const verify = vi.spyOn(crypto.subtle, 'verify');
    try {
      const [foreign, ...results] = await Promise.all([other.decode(encoded), owner.decode(encoded), owner.decode(encoded), owner.decode(encoded)]);
      expect(foreign).toBeUndefined();
      expect(results).toEqual([payload, payload, payload]);
      expect(verify).toHaveBeenCalledTimes(3);
      const first = results[0];
      if (first === undefined) throw new Error('Expected decoded sidecar');
      record(record(first).nested).value = 'changed';
      expect(results.slice(1)).toEqual([payload, payload]);
    } finally {
      verify.mockRestore();
    }
  });
  it('rejects altered signatures, altered domains, and another secret', async () => {
    const encoded = await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode({ value: 1 });
    const changed = decodeForgivingBase64(encoded);
    changed[changed.length - 1] ^= 1;
    expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(encodeBase64(changed))).toBeUndefined();
    expect(await createSidecarCodecFactory(otherSecret).codecFor(SidecarDomain.TranslatedAssistantTurn).decode(encoded)).toBeUndefined();
    const envelope = record(decode(decodeForgivingBase64(encoded).subarray(32)));
    const forged = new Uint8Array([...decodeForgivingBase64(encoded).subarray(0, 32), ...encode({ ...envelope, domain: 1 })]);
    expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(encodeBase64(forged))).toBeUndefined();
  });
  it('preserves application tags after a foreign decode', async () => {
    const codecs = createSidecarCodecFactory(secret);
    const owner = codecs.codecFor(SidecarDomain.TranslatedAssistantTurn);
    const other = codecs.codecFor(Number(1));
    const payload = {
      text: new SidecarTaggedValue(65536, [0, [1, 2, 5]]),
      nested: [new SidecarTaggedValue(65537, [2])],
      ordinary: { tag: 65536, value: [0] },
    };
    const encoded = await owner.encode(payload);
    const envelope = record(decode(decodeForgivingBase64(encoded).subarray(32)));
    const wire = record(envelope.payload);
    expect(wire.text).toEqual(new Tag([0, [1, 2, 5]], 65536));
    expect(wire.nested).toEqual([new Tag([2], 65537)]);
    expect(await other.decode(encoded)).toBeUndefined();
    const restored = record(await owner.decode(encoded));
    expect(restored).toEqual(payload);
    expect(restored.text).toBeInstanceOf(SidecarTaggedValue);
    if (!Array.isArray(restored.nested)) throw new TypeError('Expected nested references');
    expect(restored.nested[0]).toBeInstanceOf(SidecarTaggedValue);
    expect(restored.ordinary).not.toBeInstanceOf(SidecarTaggedValue);
    if (!(restored.text instanceof SidecarTaggedValue) || !Array.isArray(restored.text.value)) throw new TypeError('Expected an application tag value');
    restored.text.value.push(9);
    expect(await owner.decode(encoded)).toEqual(payload);
  });
  it('preserves raw numeric tokens and similarly shaped ordinary objects', async () => {
    const tokens = ['9007199254740993', '1e400', '1.2300e+400'];
    const payload = { values: tokens.map(rawJSON.rawJSON), ordinary: { rawJSON: tokens[0] } };
    const decoded = await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode(payload));
    if (decoded === undefined)
      throw new Error('Expected an authenticated sidecar');
    const restored = record(decoded);
    expect(JSON.stringify(restored.values)).toBe(`[${tokens.join(',')}]`);
    expect(rawJSON.isRawJSON(record(restored.ordinary))).toBe(false);
    expect(restored.ordinary).toEqual(payload.ordinary);
    expect([...encodeCBORValue(rawJSON.rawJSON('1e400'))]).toEqual([0xda, 0, 1, 0, 3, 0x65, 0x31, 0x65, 0x34, 0x30, 0x30]);
  });
  it('preserves literal __proto__ keys and ordinary object prototypes', async () => {
    const payload = record(JSON.parse('{"__proto__":{"text":"original"},"__proto_":"separate"}'));
    const decoded = await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode(payload));
    if (decoded === undefined)
      throw new Error('Expected an authenticated sidecar');
    expect(decoded).toEqual(payload);
    expect(Object.hasOwn(record(decoded), '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
  });
  it('preserves lone-surrogate strings and keys using WTF-8 Tag 273', async () => {
    const mixed = String.fromCodePoint(0x1f600) + String.fromCharCode(0xd800);
    const large = '\u8000'.repeat(3000) + String.fromCharCode(0xd800);
    expect([...encodeCBORValue(String.fromCodePoint(0x1f600))]).toEqual([0x64, 0xf0, 0x9f, 0x98, 0x80]);
    expect([...encodeCBORValue('\ud800')]).toEqual([0xd9, 1, 0x11, 0x43, 0xed, 0xa0, 0x80]);
    expect([...encodeCBORValue(large).subarray(0, 6)]).toEqual([0xd9, 1, 0x11, 0x59, 0x23, 0x2b]);
    const payload = { [mixed]: mixed, large };
    expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode(payload))).toEqual(payload);
  });
  it('restores canonical Base64 and Base64URL values from their CBOR tags', async () => {
    const bytes = Uint8Array.from({ length: 16 }, (_, index) => index);
    const payload = { base64: encodeBase64(bytes), base64url: encodeBase64url(bytes), nested: [[encodeBase64(bytes), encodeBase64url(bytes)]], short: 'AQID' };
    expect([...encodeCBORValue(payload.base64)]).toEqual([0xd6, 0x50, ...bytes]);
    expect([...encodeCBORValue(payload.base64url)]).toEqual([0xd5, 0x50, ...bytes]);
    expect(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).decode(await factory.codecFor(SidecarDomain.TranslatedAssistantTurn).encode(payload))).toEqual(payload);
  });
});
