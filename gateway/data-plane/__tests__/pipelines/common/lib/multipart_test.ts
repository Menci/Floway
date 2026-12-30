import { describe, expect, it, vi } from 'vitest';

import {
  createMultipartStreamParser,
  extractMultipartBoundary,
  MultipartParseError,
  parseMultipartBytes,
} from '../../../../src/pipelines/common/lib/multipart.ts';
import { isLazyText, unspillLazyText } from '@floway-dev/json-shared';
import { PackFileStore } from '@floway-dev/platform';
import { isLazyUploadedFile, type HttpMultipartPart } from '@floway-dev/protocols/common';
import { MemoryFileStore } from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const feedInChunks = async (
  raw: Uint8Array,
  chunkSize: number,
  options: Parameters<typeof createMultipartStreamParser>[0],
): Promise<readonly HttpMultipartPart[]> => {
  const parser = createMultipartStreamParser(options);
  for (let offset = 0; offset < raw.byteLength; offset += chunkSize) {
    await parser.feed(raw.subarray(offset, Math.min(raw.byteLength, offset + chunkSize)));
  }
  return await parser.finish();
};

describe('streaming RFC 7578 multipart parser', () => {
  it('extracts quoted, escaped, and unquoted boundaries and rejects missing or empty boundaries', () => {
    expect(extractMultipartBoundary('multipart/form-data; boundary=abc123')).toBe('abc123');
    expect(extractMultipartBoundary('multipart/form-data; boundary="a\\"b  "')).toBe('a"b');
    expect(extractMultipartBoundary('multipart/form-data; boundary="   "')).toBeNull();
    expect(extractMultipartBoundary('multipart/form-data')).toBeNull();
  });

  it('parses split boundaries, false-positive boundaries, LF-only lines, transport padding, RFC 8187 params, and epilogue identically across 1-byte and full chunks', async () => {
    const raw = concatBytes([
      textEncoder.encode('ignored preamble\r\n--B1notyet\r\n--B1 \t \r\n'),
      textEncoder.encode('Content-Disposition: form-data; name="empty"\r\n\r\n'),
      textEncoder.encode('\r\n--B1\n'),
      textEncoder.encode('Content-Disposition: form-data; name="text"; name*=UTF-8\'\'%E5%AD%97%E6%AE%B5\n\n'),
      textEncoder.encode('line1\r\n--B1notend\r\n--B1-nope\n--B1\rX\nline2'),
      textEncoder.encode('\n--B1\r\n'),
      textEncoder.encode('Content-Disposition: form-data; name="file"; filename="fallback.png"; filename*=UTF-8\'en\'%E6%B5%8B%E8%AF%95%201.png\r\n'),
      textEncoder.encode('Content-Type: image/png\r\n\r\n'),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      textEncoder.encode('\r\n--B1--ignored epilogue bytes'),
    ]);
    const contentType = 'multipart/form-data; boundary=B1';

    const expected: readonly HttpMultipartPart[] = [
      { name: 'empty', value: '' },
      { name: '字段', value: 'line1\r\n--B1notend\r\n--B1-nope\n--B1\rX\nline2' },
      {
        name: 'file',
        contentType: 'image/png',
        value: {
          name: '测试 1.png',
          mediaType: 'image/png',
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        },
      },
    ];

    expect(await parseMultipartBytes(raw, contentType)).toEqual(expected);
    expect(await feedInChunks(raw, 1, { contentType })).toEqual(expected);
    expect(await feedInChunks(textEncoder.encode('--B1--'), 1, { contentType })).toEqual([]);
  });

  it('keeps eager FormData parts zero-copy via parseMultipartBytes and classifies non-filename JSON, typed-binary, and raw-binary parts', async () => {
    const form = new FormData();
    form.append('model', 'whisper-1');
    form.append('tag[]', 'a');
    form.append('tag[]', 'b');
    form.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'clip.wav', { type: 'audio/wav' }));
    const req = new Request('http://localhost/v1/audio/transcriptions', { method: 'POST', body: form });
    const bytes = new Uint8Array(await req.arrayBuffer());

    const formParts = await parseMultipartBytes(bytes, req.headers.get('content-type')!);
    expect(formParts).toEqual([
      { name: 'model', value: 'whisper-1' },
      { name: 'tag[]', value: 'a' },
      { name: 'tag[]', value: 'b' },
      {
        name: 'file',
        contentType: 'audio/wav',
        value: { name: 'clip.wav', mediaType: 'audio/wav', bytes: new Uint8Array([1, 2, 3, 4]) },
      },
    ]);
    const filePart = formParts![3]!.value;
    if (typeof filePart === 'string' || isLazyUploadedFile(filePart)) throw new Error('expected eager uploaded file');
    expect(filePart.bytes.buffer).toBe(bytes.buffer);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const mixedRaw = concatBytes([
      textEncoder.encode('--S1\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n{"model":"m"}\r\n'),
      textEncoder.encode('--S1\r\nContent-Disposition: form-data; name="typed-bin"\r\nContent-Type: image/png\r\n\r\n'),
      pngBytes,
      textEncoder.encode('\r\n--S1\r\nContent-Disposition: form-data; name="raw-bin"\r\n\r\n'),
      pngBytes,
      textEncoder.encode('\r\n--S1\r\nContent-Disposition: form-data; name="omitted-ct"; filename="raw.bin"\r\n\r\nhello\r\n--S1--\r\n'),
    ]);
    const mixedParts = await parseMultipartBytes(mixedRaw, 'multipart/form-data; boundary="S1"');
    expect(mixedParts).toEqual([
      { name: 'request', contentType: 'application/json', value: '{"model":"m"}' },
      { name: 'typed-bin', contentType: 'image/png', value: { name: '', mediaType: 'image/png', bytes: pngBytes } },
      { name: 'raw-bin', value: { name: '', mediaType: 'application/octet-stream', bytes: pngBytes } },
      { name: 'omitted-ct', value: { name: 'raw.bin', mediaType: 'text/plain', bytes: textEncoder.encode('hello') } },
    ]);
    const omittedCtFile = mixedParts![3]!.value;
    if (typeof omittedCtFile === 'string' || isLazyUploadedFile(omittedCtFile)) throw new Error('expected eager uploaded file');
    expect(omittedCtFile.bytes.buffer).toBe(mixedRaw.buffer);

    expect(await parseMultipartBytes(
      textEncoder.encode('not-a-multipart-body'),
      'multipart/form-data; boundary=missing-boundary',
    )).toBeNull();
  });

  it('offloads large named, non-textual, and raw-binary parts into a single PackFileStore while keeping text and small files inline', async () => {
    const threshold = 4096;
    const largeAudio = new Uint8Array(threshold * 2 + 137);
    for (let i = 0; i < largeAudio.byteLength; i += 1) largeAudio[i] = (i * 17 + 3) & 0xff;

    const largeRawPng = new Uint8Array(threshold + 511);
    largeRawPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (let i = 8; i < largeRawPng.byteLength; i += 1) largeRawPng[i] = (i * 29 + 11) & 0xff;

    // Valid UTF-8 prefix followed by truncated 2-byte UTF-8 lead byte at EOF -> binary spill on finish.
    const lateInvalidUtf8 = new Uint8Array(threshold + 1);
    lateInvalidUtf8.fill(0x61, 0, threshold);
    lateInvalidUtf8[threshold] = 0xc3;

    const smallFile = new Uint8Array([1, 2, 3, 4, 5]);
    const largeText = 't'.repeat(threshold * 2);

    const raw = concatBytes([
      textEncoder.encode('--P1\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n'),
      textEncoder.encode(largeText),
      textEncoder.encode('\r\n--P1\r\nContent-Disposition: form-data; name="tiny"; filename="tiny.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'),
      smallFile,
      textEncoder.encode('\r\n--P1\r\nContent-Disposition: form-data; name="audio"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n'),
      largeAudio,
      textEncoder.encode('\r\n--P1\r\nContent-Disposition: form-data; name="raw-png"\r\n\r\n'),
      largeRawPng,
      textEncoder.encode('\r\n--P1\r\nContent-Disposition: form-data; name="late-bin"\r\n\r\n'),
      lateInvalidUtf8,
      textEncoder.encode('\r\n--P1--\r\n'),
    ]);

    const underlying = new MemoryFileStore();
    const pack = new PackFileStore({
      underlying,
      virtualKeyPrefix: 'pack/v1/virtual/',
      allocatePackFileKey: async () => 'pack/v1/test.pack',
    });
    let seq = 0;

    const parts = await feedInChunks(raw, 1024, {
      contentType: 'multipart/form-data; boundary=P1',
      offload: {
        fileStore: pack,
        allocateFileKey: () => `pack/v1/virtual/${seq++}.bin`,
        thresholdBytes: threshold,
      },
    });
    expect(await pack.commit()).toBe('pack/v1/test.pack');
    expect(parts).toHaveLength(5);

    expect(parts[0]).toEqual({ name: 'prompt', value: largeText });
    expect(parts[1]).toEqual({
      name: 'tiny',
      contentType: 'application/octet-stream',
      value: { name: 'tiny.bin', mediaType: 'application/octet-stream', bytes: smallFile },
    });

    const checkLazy = async (
      part: HttpMultipartPart,
      expectedName: string,
      expectedMediaType: string,
      expectedBytes: Uint8Array,
      expectedContentType: string | undefined,
    ) => {
      expect(part.contentType).toBe(expectedContentType);
      if (typeof part.value === 'string' || !isLazyUploadedFile(part.value)) {
        throw new Error(`expected LazyUploadedFile for ${part.name}`);
      }
      expect(part.value.name).toBe(expectedName);
      expect(part.value.mediaType).toBe(expectedMediaType);
      expect(part.value.byteLength).toBe(expectedBytes.byteLength);
      expect(isLazyText(part.value.lazyBase64)).toBe(true);
      expect(part.value.lazyBase64.chunks).toHaveLength(1);
      const blob = part.value.lazyBase64.chunks[0]!;
      expect(blob.kind).toBe('blob');
      if (blob.kind !== 'blob') throw new Error('expected blob chunk');
      expect(blob.blob.encoding).toBe('base64-binary');
      expect(blob.blob.rawByteLength).toBe(expectedBytes.byteLength);
      expect(blob.blob.textByteLength).toBe(Math.ceil(expectedBytes.byteLength / 3) * 4);
      expect(blob.blob.jsonEscapedByteLength).toBe(blob.blob.textByteLength);
      expect(await pack.get(blob.blob.fileKey)).toEqual(expectedBytes);
      expect(await unspillLazyText(part.value.lazyBase64, pack)).toBe(
        Buffer.from(expectedBytes).toString('base64'),
      );
    };

    await checkLazy(parts[2]!, 'clip.wav', 'audio/wav', largeAudio, 'audio/wav');
    await checkLazy(parts[3]!, '', 'application/octet-stream', largeRawPng, undefined);
    await checkLazy(parts[4]!, '', 'application/octet-stream', lateInvalidUtf8, undefined);
  });

  it('rejects malformed dispositions, invalid RFC 8187 parameters, oversized headers, truncated bodies, and aborts active writers on error or signal abort', async () => {
    const contentType = 'multipart/form-data; boundary=E1';

    expect(await parseMultipartBytes(
      textEncoder.encode('--E1\r\nContent-Disposition: form-data; name="f"; filename*=ISO-8859-1\'\'%E9.png\r\n\r\nhi\r\n--E1--\r\n'),
      contentType,
    )).toBeNull();
    expect(await parseMultipartBytes(
      textEncoder.encode('--E1\r\nContent-Disposition: form-data; name="f"; filename*=UTF-8\'\'%ZZ.png\r\n\r\nhi\r\n--E1--\r\n'),
      contentType,
    )).toBeNull();

    const hugeHeader = textEncoder.encode(`--E1\r\nX-Pad: ${'a'.repeat(70 * 1024)}\r\nContent-Disposition: form-data; name="a"\r\n\r\nhi\r\n--E1--\r\n`);
    await expect(feedInChunks(hugeHeader, 4096, { contentType })).rejects.toBeInstanceOf(MultipartParseError);

    const underlying = new MemoryFileStore();
    const pack = new PackFileStore({
      underlying,
      virtualKeyPrefix: 'pack/v1/virtual/',
      allocatePackFileKey: async () => 'pack/v1/abort.pack',
    });
    const putStreamSpy = vi.spyOn(pack, 'putStream');
    const parser = createMultipartStreamParser({
      contentType,
      offload: {
        fileStore: pack,
        allocateFileKey: () => 'pack/v1/virtual/0.bin',
        thresholdBytes: 1024,
      },
    });
    await parser.feed(concatBytes([
      textEncoder.encode('--E1\r\nContent-Disposition: form-data; name="file"; filename="x.bin"\r\n\r\n'),
      new Uint8Array(2048),
    ]));
    expect(putStreamSpy).toHaveBeenCalledTimes(1);
    expect(pack.getPackFileKey()).toBe('pack/v1/abort.pack');
    await expect(parser.finish()).rejects.toBeInstanceOf(MultipartParseError);
    await expect(putStreamSpy.mock.results[0]!.value).rejects.toBeUndefined();
    await pack.close();
    expect(await underlying.get('pack/v1/abort.pack')).toBeNull();

    const ac = new AbortController();
    ac.abort(new Error('client gone'));
    const abortedParser = createMultipartStreamParser({ contentType, signal: ac.signal });
    await expect(abortedParser.feed(textEncoder.encode('--E1--'))).rejects.toThrow('client gone');
  });
});
