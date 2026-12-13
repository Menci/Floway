import { describe, expect, it, vi } from 'vitest';

import {
  createJsonSpillStreamParser,
  JsonStreamParseError,
  type JsonSpillStreamOptions,
} from '../../src/hosts/json-spill-stream.ts';
import {
  BLOB_SPILL_THRESHOLD_BYTES,
  parseStoredOpenAIResponsesPayload,
  prepareStoredOpenAIResponsesPayload,
  writePreparedStoredOpenAIResponsesPayload,
} from '@floway-dev/gateway-repo/testing';
import type { FileStore } from '@floway-dev/platform';
import { derivePolyHashKey } from '@floway-dev/poly-hash';
import {
  encodeBase64,
  isLazyText,
  isRawNumber,
  materializeLazyTextInValue,
  parseJSONWithRawNumbers,
  type ExternalBlobEncoding,
  type LazyText,
} from '@floway-dev/protocols/common';
import { MemoryFileStore } from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();
const POLY_KEY = derivePolyHashKey('json-spill-stream-test-secret', 'floway:egress-prefix:v2');

const parseJsonStreamWithSpill = async (
  stream: ReadableStream<Uint8Array>,
  options: JsonSpillStreamOptions,
): Promise<unknown> => {
  const parser = createJsonSpillStreamParser(options);
  const reader = stream.getReader();
  const signal = options.signal;
  const abortState: { cancel: Promise<void> | null } = { cancel: null };
  const onAbort = (): void => {
    abortState.cancel = reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  try {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      }
      if (done) break;
      await parser.feed(value);
    }
    return await parser.finish();
  } catch (error) {
    await parser.abort(error);
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (abortState.cancel !== null) await abortState.cancel;
    reader.releaseLock();
  }
};

const streamFromBytes = (bytes: Uint8Array, chunkSizes: readonly number[]): ReadableStream<Uint8Array> => {
  let offset = 0;
  let sizeIndex = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const step = chunkSizes[sizeIndex % chunkSizes.length]!;
      sizeIndex += 1;
      const end = Math.min(offset + step, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
};

const makeSpillHarness = (baseStore: FileStore = new MemoryFileStore()) => {
  const activeKeys = new Set<string>();
  const allocatedKeys: string[] = [];
  const discardedKeys: string[] = [];
  let seq = 0;
  return {
    fileStore: baseStore,
    activeKeys,
    allocatedKeys,
    discardedKeys,
    allocateStagedKey: async (encoding: ExternalBlobEncoding): Promise<string> => {
      const ext = encoding === 'base64-binary' ? 'bin' : 'txt';
      const key = `test-inbound/blob-${seq++}.${ext}`;
      activeKeys.add(key);
      allocatedKeys.push(key);
      return key;
    },
    discardStagedKey: async (fileKey: string): Promise<void> => {
      activeKeys.delete(fileKey);
      discardedKeys.push(fileKey);
      await baseStore.deleteKeys([fileKey]);
    },
  };
};

const makeBinaryBytes = (length: number, seed: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
};

const stripFileKeys = (lazy: LazyText) =>
  lazy.chunks.map(chunk =>
    chunk.kind === 'inline'
      ? chunk
      : {
          kind: 'blob' as const,
          blob: {
            encoding: chunk.blob.encoding,
            rawByteLength: chunk.blob.rawByteLength,
            textByteLength: chunk.blob.textByteLength,
            jsonEscapedByteLength: chunk.blob.jsonEscapedByteLength,
            sha256: chunk.blob.sha256,
            jsonEscapedPolyHash: chunk.blob.jsonEscapedPolyHash,
          },
        });

const referenceLazyValue = async (value: unknown): Promise<unknown> => {
  const refFiles = new MemoryFileStore();
  const prepared = await prepareStoredOpenAIResponsesPayload('ref-item', 'ref-key', { item: value }, POLY_KEY, refFiles);
  await writePreparedStoredOpenAIResponsesPayload(prepared, refFiles);
  const parsed = await parseStoredOpenAIResponsesPayload('ref-item', prepared.payloadJson, prepared.file?.key ?? null, refFiles);
  if (parsed === null) throw new Error('reference payload failed to parse');
  return parsed.item;
};

describe('parseJsonStreamWithSpill', () => {
  it('matches parseJSONWithRawNumbers structurally and on raw numbers, escapes, __proto__, and 1-byte chunked UTF-8/surrogate pairs', async () => {
    const rawJson
      = '{\n'
      + '  "primitives": [true, false, null, 0, -0, 42, -123, 1.0, 0.0, 1e5, 1e-7, 1E+10, 9007199254740993, -9007199254740993, 1e500],\n'
      + '  "empty": [{}, []],\n'
      + '  "dup": 1, "dup": 2,\n'
      + '  "__proto__": { "polluted": false },\n'
      + '  "escapes": "quote=\\" slash=\\\\ fwd=\\/ ctrl=\\b\\f\\n\\r\\t hex=\\u0041\\u001b\\u4e2d",\n'
      + '  "surrogatePairEscaped": "hi \\uD83D\\uDE00 ok",\n'
      + '  "surrogatePairUtf8": "hi 😀 中文 ok",\n'
      + '  "loneHigh": "a\\uD800b",\n'
      + '  "loneLow": "a\\uDC00b",\n'
      + '  "loneHighBeforePair": "\\uD800\\uD83D\\uDE00",\n'
      + '  "loneHighAtEnd": "end\\uDBFF"\n'
      + '}';

    const expected = parseJSONWithRawNumbers(rawJson) as Record<string, unknown>;
    const bytes = textEncoder.encode(rawJson);

    for (const chunkSizes of [[1], [2, 3, 5], [7], [64], [bytes.byteLength]]) {
      const harness = makeSpillHarness();
      const parsed = await parseJsonStreamWithSpill(streamFromBytes(bytes, chunkSizes), {
        fileStore: harness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: harness.allocateStagedKey,
        discardStagedKey: harness.discardStagedKey,
      }) as Record<string, unknown>;

      expect(harness.allocatedKeys).toHaveLength(0);
      expect(JSON.stringify(parsed)).toBe(JSON.stringify(expected));
      expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
      expect(parsed.escapes).toBe(expected.escapes);
      expect(parsed.surrogatePairEscaped).toBe('hi 😀 ok');
      expect(parsed.surrogatePairUtf8).toBe('hi 😀 中文 ok');
      expect(parsed.loneHigh).toBe('a\uD800b');
      expect(parsed.loneLow).toBe('a\uDC00b');
      expect(parsed.loneHighBeforePair).toBe('\uD800😀');
      expect(parsed.loneHighAtEnd).toBe('end\uDBFF');

      const nums = parsed.primitives as unknown[];
      const expectedNums = expected.primitives as unknown[];
      expect(nums).toHaveLength(expectedNums.length);
      for (let i = 0; i < nums.length; i += 1) {
        expect(isRawNumber(nums[i])).toBe(isRawNumber(expectedNums[i]));
        expect(JSON.stringify(nums[i])).toBe(JSON.stringify(expectedNums[i]));
      }
    }

    // Bare root number, literal, and string values terminated directly by EOF.
    for (const rootRaw of ['9007199254740993', '-0', '0', 'true', 'false', 'null', '"bare"']) {
      const harness = makeSpillHarness();
      const actual = await parseJsonStreamWithSpill(streamFromBytes(textEncoder.encode(rootRaw), [1]), {
        fileStore: harness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: harness.allocateStagedKey,
        discardStagedKey: harness.discardStagedKey,
      });
      const expectedRoot = parseJSONWithRawNumbers(rootRaw);
      expect(isRawNumber(actual)).toBe(isRawNumber(expectedRoot));
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expectedRoot));
    }
  });

  it('produces bit-exact ExternalBlobRef parity with prepareStoredOpenAIResponsesPayload for base64-binary, data URLs, and escaped UTF-8', async () => {
    // 0-pad, 1-pad (`=`), and 2-pad (`==`) canonical Base64 above 32 KiB.
    const rawB64NoPad = encodeBase64(makeBinaryBytes(24_576, 1));
    const rawB64OnePad = encodeBase64(makeBinaryBytes(24_578, 2));
    const rawB64TwoPad = encodeBase64(makeBinaryBytes(24_577, 3));
    const pngDataUrl = `data:image/png;base64,${encodeBase64(makeBinaryBytes(25_000, 4))}`;
    const paramDataUrl = `data:text/plain;charset=utf-8;base64,${encodeBase64(makeBinaryBytes(24_600, 5))}`;
    // Data URL whose base64 body is 32,764 (< 32 KiB) while total UTF-8 is 32,786 (>= 32 KiB):
    // must spill the full string as `utf8`, matching `prepareStoredOpenAIResponsesPayload`.
    const shortBodyDataUrl = `data:image/png;base64,${encodeBase64(makeBinaryBytes(24_573, 6))}`;
    // Escaped & multi-byte UTF-8 including `\/` and `\u0041` wire forms that canonicalize differently.
    const utf8Text = `Start "quote" \\ / A \b\f\n\r\t \u001b 中文😀\n${'line-body-中文-"q"\\\n'.repeat(2_000)}`;
    const exactBelowAscii = 'a'.repeat(BLOB_SPILL_THRESHOLD_BYTES - 1);
    const exactAtAscii = 'b'.repeat(BLOB_SPILL_THRESHOLD_BYTES);
    // 10,922 CJK chars = 32,766 UTF-8 bytes (inline); 10,923 CJK chars = 32,769 UTF-8 bytes (spilled).
    const cjkBelow = '中'.repeat(10_922);
    const cjkAt = '中'.repeat(10_923);

    const payload = {
      rawB64NoPad,
      rawB64OnePad,
      rawB64TwoPad,
      pngDataUrl,
      paramDataUrl,
      shortBodyDataUrl,
      utf8Text,
      exactBelowAscii,
      exactAtAscii,
      cjkBelow,
      cjkAt,
      arguments: 'a'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024),
      encrypted_content: 'e'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024),
      fingerprint: { nested: 'f'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024) },
      loneEarly: `\uD800${'z'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024)}`,
      loneLateUtf8: `${'hello-utf8-line\n'.repeat(2_500)}\uD800tail`,
      loneLateBase64: `${'A'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024)}\uDC00tail`,
    };

    // Inject non-canonical wire escapes (`\/`, `\u0041`) to verify canonical
    // `writeJsonStringContent` hashing matches `prepareStoredOpenAIResponsesPayload`.
    const wireJson = JSON.stringify(payload)
      .replace('Start \\"quote\\" \\\\ / A', 'Start \\"quote\\" \\\\ \\/ \\u0041');

    const harness = makeSpillHarness();
    const putStreamSpy = vi.spyOn(harness.fileStore, 'putStream');

    // Feed through awkward prime-sized chunks to cross every boundary (4-char base64, UTF-8, escapes).
    const parsed = await parseJsonStreamWithSpill(
      streamFromBytes(textEncoder.encode(wireJson), [13, 4099, 7, 1021, 1, 1]),
      {
        fileStore: harness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: harness.allocateStagedKey,
        discardStagedKey: harness.discardStagedKey,
      },
    ) as Record<string, unknown>;

    const reference = await referenceLazyValue(payload) as Record<string, unknown>;

    expect(putStreamSpy).toHaveBeenCalled();

    // Non-spilled keys, sub-threshold values, and lone-surrogate strings stay plain inline strings.
    for (const inlineKey of ['exactBelowAscii', 'cjkBelow', 'arguments', 'encrypted_content', 'loneEarly', 'loneLateUtf8', 'loneLateBase64'] as const) {
      expect(typeof parsed[inlineKey], inlineKey).toBe('string');
      expect(parsed[inlineKey]).toBe(payload[inlineKey]);
    }
    expect(typeof (parsed.fingerprint as { nested: unknown }).nested).toBe('string');
    expect((parsed.fingerprint as { nested: string }).nested).toBe(payload.fingerprint.nested);

    // Every spilled leaf matches `prepareStoredOpenAIResponsesPayload` on encoding, byte lengths, sha256, and jsonEscapedPolyHash.
    for (const spilledKey of [
      'rawB64NoPad',
      'rawB64OnePad',
      'rawB64TwoPad',
      'pngDataUrl',
      'paramDataUrl',
      'shortBodyDataUrl',
      'utf8Text',
      'exactAtAscii',
      'cjkAt',
    ] as const) {
      expect(isLazyText(parsed[spilledKey]), spilledKey).toBe(true);
      expect(isLazyText(reference[spilledKey]), spilledKey).toBe(true);
      expect(stripFileKeys(parsed[spilledKey] as LazyText), spilledKey).toEqual(
        stripFileKeys(reference[spilledKey] as LazyText),
      );
    }

    // Late lone-surrogate fallbacks discarded their tentative keys cleanly.
    expect(harness.discardedKeys).toHaveLength(2);
    expect(harness.activeKeys.size).toBe(9);
    for (const discarded of harness.discardedKeys) {
      expect(await harness.fileStore.get(discarded)).toBeNull();
    }

    // Materializing the full parsed object reproduces the exact original payload.
    expect(await materializeLazyTextInValue(parsed, harness.fileStore)).toEqual(payload);
  });

  it('recovers cleanly with bit-exact UTF-8 fallback when a > 32 KiB canonical Base64 prefix turns non-Base64, non-mod-4, bad-padding, or post-padding text', async () => {
    const b64Prefix = encodeBase64(makeBinaryBytes(27_000, 9)); // 36,000 canonical base64 chars
    const payload = {
      fakeRawBase64: `${b64Prefix} then "quoted" text\n中文😀`,
      fakeDataUrlBase64: `data:image/png;base64,${b64Prefix}!not-base64`,
      nonMod4Len1: `${b64Prefix}A`,
      nonMod4Len2: `${b64Prefix}AB`,
      nonMod4Len3: `${b64Prefix}ABC`,
      badTwoPadBits: `${b64Prefix}AB==`,
      badOnePadBits: `${b64Prefix}AAB=`,
      charsAfterValidPad: `${b64Prefix}AA==extra`,
      earlyPadAtZero: `${b64Prefix}==`,
    };

    // Wrap MemoryFileStore so `getStream` returns tiny non-multiple-of-3 chunks
    // (1, 2, 4, 5 bytes) to stress the 3-byte re-encoding remainder loop during fallback!
    const backing = new MemoryFileStore();
    const chunkedFileStore: FileStore = {
      put: (k, b) => backing.put(k, b),
      putStream: (k, s) => backing.putStream(k, s),
      get: k => backing.get(k),
      deleteKeys: ks => backing.deleteKeys(ks),
      async getStream(key) {
        const bytes = await backing.get(key);
        if (bytes === null) return null;
        return streamFromBytes(bytes, [1, 2, 4, 5, 7, 13, 1025]);
      },
    };

    const harness = makeSpillHarness(chunkedFileStore);
    const parsed = await parseJsonStreamWithSpill(
      streamFromBytes(textEncoder.encode(JSON.stringify(payload)), [4096, 1, 1, 1, 3, 2, 1009]),
      {
        fileStore: harness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: harness.allocateStagedKey,
        discardStagedKey: harness.discardStagedKey,
      },
    ) as Record<string, unknown>;

    const reference = await referenceLazyValue(payload) as Record<string, unknown>;

    for (const key of Object.keys(payload) as Array<keyof typeof payload>) {
      expect(isLazyText(parsed[key]), key).toBe(true);
      expect(stripFileKeys(parsed[key] as LazyText), key).toEqual(
        stripFileKeys(reference[key] as LazyText),
      );
    }

    // All 9 tentative base64-binary keys were discarded and deleted; only the 9 final utf8 keys remain!
    expect(harness.discardedKeys).toHaveLength(9);
    expect(harness.activeKeys.size).toBe(9);
    for (const discarded of harness.discardedKeys) {
      expect(await backing.get(discarded)).toBeNull();
    }

    expect(await materializeLazyTextInValue(parsed, backing)).toEqual(payload);
  });

  it('respects allowedRootKeys so top-level defaults stay inline while input spills', async () => {
    const big = 'x'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 100);
    const payload = {
      model: 'gpt-test',
      instructions: big,
      input: [{ type: 'message', role: 'user', content: big }],
    };

    const harness = makeSpillHarness();
    const parsed = await parseJsonStreamWithSpill(
      streamFromBytes(textEncoder.encode(JSON.stringify(payload)), [2048]),
      {
        fileStore: harness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: harness.allocateStagedKey,
        discardStagedKey: harness.discardStagedKey,
        allowedRootKeys: new Set(['input']),
      },
    ) as { instructions: unknown; input: Array<{ content: unknown }> };

    expect(typeof parsed.instructions).toBe('string');
    expect(parsed.instructions).toBe(big);
    expect(isLazyText(parsed.input[0]!.content)).toBe(true);
    expect(harness.activeKeys.size).toBe(1);
    expect(await materializeLazyTextInValue(parsed, harness.fileStore)).toEqual(payload);
  });

  it('rejects empty, malformed JSON, and invalid UTF-8 inputs with structured errors and aborts in-flight spills', async () => {
    const emptyHarness = makeSpillHarness();
    await expect(
      parseJsonStreamWithSpill(streamFromBytes(new Uint8Array(0), [1]), {
        fileStore: emptyHarness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: emptyHarness.allocateStagedKey,
        discardStagedKey: emptyHarness.discardStagedKey,
      }),
    ).rejects.toSatisfy(err => err instanceof JsonStreamParseError && err.code === 'empty');

    const malformedCases = [
      '   \n\t  ',
      '{',
      '}',
      '[1,]',
      '{"a":1,}',
      '{"a":01}',
      '{"a":-01}',
      '{"a":+1}',
      '{"a":1.}',
      '{"a":.5}',
      '{"a":1e}',
      '{"a":1e+}',
      '{"a":tru}',
      '{"a":truex}',
      '{"a":"raw\nnewline"}',
      '{"a":"bad\\x20escape"}',
      '{"a":"\\u123g"}',
      '{"a":"\\u12"}',
      '{} {}',
      '123true',
      `{"big":"${'a'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024)}`,
    ];

    for (const raw of malformedCases) {
      const harness = makeSpillHarness();
      await expect(
        parseJsonStreamWithSpill(streamFromBytes(textEncoder.encode(raw), [17, 4096]), {
          fileStore: harness.fileStore,
          polyHashKey: POLY_KEY,
          allocateStagedKey: harness.allocateStagedKey,
          discardStagedKey: harness.discardStagedKey,
        }),
        raw.slice(0, 40),
      ).rejects.toSatisfy(err => err instanceof JsonStreamParseError && err.code === 'invalid_json');
    }

    const invalidUtf8Cases = [
      new Uint8Array([0xff, 0xfe, 0x41]),
      // Truncated 4-byte emoji inside a JSON string
      new Uint8Array([...textEncoder.encode('{"s":"'), 0xf0, 0x9f, 0x98]),
      // Overlong UTF-8 encoding of ASCII '/'
      new Uint8Array([...textEncoder.encode('{"s":"'), 0xc0, 0xaf, ...textEncoder.encode('"}')]),
      // UTF-8 encoded lone surrogate U+D800
      new Uint8Array([...textEncoder.encode('{"s":"'), 0xed, 0xa0, 0x80, ...textEncoder.encode('"}')]),
    ];

    for (const bytes of invalidUtf8Cases) {
      const harness = makeSpillHarness();
      await expect(
        parseJsonStreamWithSpill(streamFromBytes(bytes, [3]), {
          fileStore: harness.fileStore,
          polyHashKey: POLY_KEY,
          allocateStagedKey: harness.allocateStagedKey,
          discardStagedKey: harness.discardStagedKey,
        }),
      ).rejects.toSatisfy(err => err instanceof JsonStreamParseError && err.code === 'invalid_utf8');
    }
  });

  it('aborts active FileStore.putStream cleanly on mid-stream AbortSignal and propagates FileStore write failures', async () => {
    const abortController = new AbortController();
    const putStreamCancelled = vi.fn();
    const backing = new MemoryFileStore();
    const spyStore: FileStore = {
      put: (k, b) => backing.put(k, b),
      get: k => backing.get(k),
      getStream: k => backing.getStream(k),
      deleteKeys: ks => backing.deleteKeys(ks),
      async putStream(key, body) {
        const reader = body.getReader();
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch (err) {
          putStreamCancelled(err);
          throw err;
        } finally {
          reader.releaseLock();
        }
      },
    };

    const harness = makeSpillHarness(spyStore);
    let step = 0;
    const abortingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        step += 1;
        if (step === 1) {
          controller.enqueue(textEncoder.encode(`{"text":"${'x'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024)}`));
          return;
        }
        abortController.abort(new DOMException('client aborted upload', 'AbortError'));
        controller.enqueue(textEncoder.encode('more-text"}'));
      },
    });

    await expect(
      parseJsonStreamWithSpill(abortingStream, {
        fileStore: harness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: harness.allocateStagedKey,
        discardStagedKey: harness.discardStagedKey,
        signal: abortController.signal,
      }),
    ).rejects.toThrow('client aborted upload');
    expect(putStreamCancelled).toHaveBeenCalledTimes(1);

    // Also verify a FileStore.putStream that rejects immediately without reading `body`
    // does not deadlock `writer.write()` and surfaces the exact original error.
    const diskError = new Error('simulated putStream disk full');
    const failingStore: FileStore = {
      put: () => Promise.reject(diskError),
      putStream: () => Promise.reject(diskError),
      get: () => Promise.resolve(null),
      getStream: () => Promise.resolve(null),
      deleteKeys: () => Promise.resolve(),
    };
    const failHarness = makeSpillHarness(failingStore);
    await expect(
      parseJsonStreamWithSpill(
        streamFromBytes(textEncoder.encode(JSON.stringify({ text: 'y'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 1024) })), [16 * 1024]),
        {
          fileStore: failHarness.fileStore,
          polyHashKey: POLY_KEY,
          allocateStagedKey: failHarness.allocateStagedKey,
          discardStagedKey: failHarness.discardStagedKey,
        },
      ),
    ).rejects.toBe(diskError);
  });

  it('preserves leading BOM on late lone-surrogate UTF-8 fallback, preserves header+carry on base64 fallback, spills comma-less data: strings, and awaits putStream cleanup errors', async () => {
    // 1. Leading U+FEFF (UTF-8 BOM) preserved verbatim on late lone-surrogate fallbackUtf8ToInline.
    const bomText = `\uFEFF${'utf8-body-line\n'.repeat(2_500)}\uD800tail`;
    // 2. Non-empty `data:<mime>;base64,` header + non-empty `b64Carry` ('AB') before late lone surrogate.
    const validBase64Body = encodeBase64(makeBinaryBytes(30 * 1024, 99));
    const headerCarryBase64Lone = `data:image/png;base64,${validBase64Body}AB\uDC00tail`;
    // 3. Comma-less `data:` string exceeding MAX_INLINE_DATA_URL_HEADER_CHARS (4 KiB) spills as UTF-8.
    const commaLessData = `data:not-a-header-${'q'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 5_000)}`;

    const payload = {
      bomText,
      headerCarryBase64Lone,
      commaLessData,
    };

    const harness = makeSpillHarness();
    const parsed = await parseJsonStreamWithSpill(
      streamFromBytes(textEncoder.encode(JSON.stringify(payload)), [4096]),
      {
        fileStore: harness.fileStore,
        polyHashKey: POLY_KEY,
        allocateStagedKey: harness.allocateStagedKey,
        discardStagedKey: harness.discardStagedKey,
      },
    ) as Record<string, unknown>;

    expect(parsed.bomText).toBe(bomText);
    expect(parsed.headerCarryBase64Lone).toBe(headerCarryBase64Lone);
    expect(harness.discardedKeys).toHaveLength(2);

    expect(isLazyText(parsed.commaLessData)).toBe(true);
    const ref = await referenceLazyValue(payload) as Record<string, unknown>;
    expect(stripFileKeys(parsed.commaLessData as LazyText)).toEqual(stripFileKeys(ref.commaLessData as LazyText));
    expect(await materializeLazyTextInValue(parsed.commaLessData, harness.fileStore)).toBe(commaLessData);

    // 4. FileStore.putStream that cancels `body` and awaits async cleanup before rejecting
    // must be awaited to completion and surface the causal error (not a generic stream close error).
    for (const triggerAt of ['write', 'finish'] as const) {
      let cleanupCompleted = false;
      const causalError = new Error(`causal putStream failure during ${triggerAt}`);
      const cancelAndCleanupStore: FileStore = {
        put: () => Promise.resolve(),
        get: () => Promise.resolve(null),
        getStream: () => Promise.resolve(null),
        deleteKeys: () => Promise.resolve(),
        async putStream(_key, body) {
          const reader = body.getReader();
          try {
            if (triggerAt === 'write') {
              await reader.read();
            } else {
              // Read first chunk so `write()` completes, then cancel before `close()`.
              await reader.read();
            }
            await reader.cancel();
            await new Promise(resolve => setTimeout(resolve, 15));
            cleanupCompleted = true;
            throw causalError;
          } finally {
            reader.releaseLock();
          }
        },
      };

      const textBody = triggerAt === 'write'
        ? 'w'.repeat(BLOB_SPILL_THRESHOLD_BYTES * 3)
        : 'f'.repeat(BLOB_SPILL_THRESHOLD_BYTES + 16);
      const cleanupHarness = makeSpillHarness(cancelAndCleanupStore);
      await expect(
        parseJsonStreamWithSpill(
          streamFromBytes(textEncoder.encode(JSON.stringify({ text: textBody })), [BLOB_SPILL_THRESHOLD_BYTES + 64]),
          {
            fileStore: cleanupHarness.fileStore,
            polyHashKey: POLY_KEY,
            allocateStagedKey: cleanupHarness.allocateStagedKey,
            discardStagedKey: cleanupHarness.discardStagedKey,
          },
        ),
      ).rejects.toBe(causalError);
      expect(cleanupCompleted).toBe(true);
    }
  });
});
