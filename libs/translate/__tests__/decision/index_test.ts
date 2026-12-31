import { describe, expect, test } from 'vitest';

import {
  decisionRequestIncompatibility,
  parseDecisionRequest,
  parseDecisionResponse,
  parseSystemOneMultipartRequest,
  renderDecisionResponse,
  serializeDecisionRequest,
  type CanonicalDecisionRequest,
} from '../../src/decision/index.ts';
import {
  createLazyText,
  encodeBase64,
  isLazyText,
  parseJSONWithRawNumbers,
  unspillAllLazyText,
  type LazyText,
  type LazyTextBlobByteRange,
  type LazyTextBlobStore,
} from '@floway-dev/json-shared';
import type { HttpMultipartPart } from '@floway-dev/protocols/common';

const choiceRequest = {
  model: 'microsoft-decision-1',
  state: 'The API returns 500 on every call.',
  questions: {
    team: {
      type: 'choice',
      instructions: 'Which team should handle this ticket?',
      criteria: { billing: 'Charges, invoices, and refunds', engineering: 'Bugs, errors, and outages' },
    },
  },
};

describe('decision request ingress', () => {

  test('rejects unknown top-level arguments the way System One does', () => {
    expect(() => parseDecisionRequest('typesafe-systemone', { ...choiceRequest, stream: true })).toThrow();
  });
});

describe('decision request serialization', () => {
  test('checks candidates without serializing structured state for every model', () => {
    let reads = 0;
    const state = { get value() { reads++; return 'example'; } };
    const request: CanonicalDecisionRequest = {
      state: { kind: 'json', value: state },
      questions: [{ type: 'noul', name: 'q', instructions: { kind: 'text', value: 'Check' } }],
    };
    expect(decisionRequestIncompatibility('gemini-decisions', request)).toBeNull();
    expect(reads).toBe(0);
    expect(serializeDecisionRequest('gemini-decisions', 'target', request).input)
      .toEqual({ type: 'text', text: '{"value":"example"}' });
    expect(reads).toBe(1);
  });

  test('reports unsupported OpenAI instruction media when emitting the target request', () => {
    const request: CanonicalDecisionRequest = {
      state: { kind: 'text', value: 'x' },
      questions: [{
        type: 'noul',
        name: 'q',
        instructions: { kind: 'parts', parts: [{ type: 'audio', source: { uri: 'https://example.invalid/audio' } }] },
      }],
    };
    expect(decisionRequestIncompatibility('openai-decisions', request)).toBeNull();
    expect(() => serializeDecisionRequest('openai-decisions', 'target', request))
      .toThrow('audio evidence cannot reach an OpenAI Decisions target');
  });

  test('the OpenAI dialect renames noul to predicate and expands criteria', () => {
    const parsed = parseDecisionRequest('typesafe-systemone', {
      model: 'jev-1.13',
      state: 's',
      questions: {
        is_bug: { type: 'noul', instructions: 'Is it a bug?' },
        team: { type: 'choice', instructions: 'Team?', criteria: { billing: 'Charges', other: null } },
        severity: { type: 'score', instructions: 'Severity?', criteria: ['Low', 'High'] },
      },
    });
    const wire = serializeDecisionRequest('openai-decisions', 'gpt-6-luna', parsed.request) as {
      input: unknown; model: string;
      questions: readonly Record<string, unknown>[];
    };
    expect(wire.model).toBe('gpt-6-luna');
    expect(wire.input).toBe('s');
    expect(wire.questions[0]).toEqual({ type: 'predicate', name: 'is_bug', instructions: 'Is it a bug?' });
    expect(wire.questions[1]).toEqual({
      type: 'choice',
      name: 'team',
      instructions: 'Team?',
      choices: [{ value: 'billing', description: 'Charges' }, { value: 'other' }],
    });
    expect(wire.questions[2]).toEqual({
      type: 'score',
      name: 'severity',
      instructions: 'Severity?',
      levels: [{ label: 'Low' }, { label: 'High' }],
    });
  });
});

describe('decision response parsing', () => {
  test('parses the observed Copilot / Azure System One response', () => {
    const body = {
      model: 'microsoft-decision-1',
      answers: {
        team: {
          choice: 'engineering',
          confidence: 0.9997532109087481,
          probabilities: { billing: 0.00012339454562592273, engineering: 0.9998766054543741 },
          type: 'choice',
        },
      },
      usage: { input_tokens: 56, output_tokens: 1 },
    };
    const response = parseDecisionResponse('typesafe-systemone', body);
    expect(response.model).toBe('microsoft-decision-1');
    expect(response.answers).toEqual([
      {
        type: 'choice',
        name: 'team',
        choice: 'engineering',
        confidence: 0.9997532109087481,
        probabilities: [
          { value: 'billing', probability: 0.00012339454562592273 },
          { value: 'engineering', probability: 0.9998766054543741 },
        ],
      },
    ]);
    expect(response.usage).toEqual({ inputTokens: 56, outputTokens: 1 });
  });

  test('parses the OpenAI answers array and folds value lists into maps', () => {
    const response = parseDecisionResponse('openai-decisions', {
      model: 'gpt-6-luna',
      answers: [
        { type: 'predicate', name: 'damage', probability: 0.92 },
        { type: 'choice', name: 'dept', choice: 'billing', confidence: 0.93, probabilities: [{ value: 'billing', probability: 0.95 }, { value: 'other', probability: 0.05 }] },
        { type: 'score', name: 'sev', score: 1.1, confidence: 0.55, probabilities: [{ value: 0, label: 'Cosmetic', probability: 0.1 }, { value: 2, label: 'Blocked', probability: 0.9 }] },
      ],
    });
    expect(response.usage).toEqual({});
    expect(response.answers).toEqual([
      { type: 'noul', name: 'damage', noul: 0.92 },
      { type: 'choice', name: 'dept', choice: 'billing', confidence: 0.93, probabilities: [{ value: 'billing', probability: 0.95 }, { value: 'other', probability: 0.05 }] },
      { type: 'score', name: 'sev', score: 1.1, confidence: 0.55, probabilities: [{ value: 0, label: 'Cosmetic', probability: 0.1 }, { value: 2, label: 'Blocked', probability: 0.9 }], legend: { '0': 'Cosmetic', '2': 'Blocked' } },
    ]);
  });

  test('parses OpenAI prompt-caching usage details and keeps them only on the OpenAI wire', () => {
    const body = {
      model: 'gpt-6-luna',
      answers: [{ type: 'predicate', name: 'damage', probability: 0.92 }],
      usage: {
        input_tokens: 1200,
        input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 100 },
        output_tokens: 0,
      },
    };
    const expectedUsage = {
      inputTokens: 1200,
      cachedTokens: 1000,
      cacheWriteTokens: 100,
      outputTokens: 0,
    };
    const response = parseDecisionResponse('openai-decisions', body);
    expect(response.usage).toEqual(expectedUsage);
    expect(renderDecisionResponse('openai-decisions', response)).toEqual({
      model: 'gpt-6-luna',
      answers: [{ type: 'predicate', name: 'damage', probability: 0.92 }],
      usage: {
        input_tokens: 1200,
        input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 100 },
        output_tokens: 0,
      },
    });
    expect(renderDecisionResponse('typesafe-systemone', response)).toEqual({
      model: 'gpt-6-luna',
      answers: { damage: { type: 'noul', noul: 0.92 } },
      usage: { input_tokens: 1200, output_tokens: 0 },
    });
    // Rendering reads canonical `response.usage` rather than re-parsing `response.raw`.
    expect(renderDecisionResponse('openai-decisions', {
      ...response,
      raw: {},
      usage: { inputTokens: 10, outputTokens: 2 },
    })).toEqual({
      model: 'gpt-6-luna',
      answers: [{ type: 'predicate', name: 'damage', probability: 0.92 }],
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  });
});

describe('OpenAI Decisions ingress', () => {

  test('renders an OpenAI answer array from a System One target response', () => {
    const response = parseDecisionResponse('typesafe-systemone', {
      answers: {
        is_bug: { type: 'noul', noul: 0.92 },
        team: { type: 'choice', choice: 'billing', confidence: 0.93, probabilities: { billing: 0.95, other: 0.05 } },
        sev: { type: 'score', score: 1.1, confidence: 0.55, probabilities: { '0': 0.1, '2': 0.9 }, legend: { '0': 'Cosmetic', '2': 'Blocked' } },
      },
      usage: { input_tokens: 12 },
    });
    expect(renderDecisionResponse('openai-decisions', response)).toEqual({
      answers: [
        { type: 'predicate', name: 'is_bug', probability: 0.92 },
        { type: 'choice', name: 'team', choice: 'billing', confidence: 0.93, probabilities: [{ value: 'billing', probability: 0.95 }, { value: 'other', probability: 0.05 }] },
        { type: 'score', name: 'sev', score: 1.1, confidence: 0.55, probabilities: [{ value: 0, label: 'Cosmetic', probability: 0.1 }, { value: 2, label: 'Blocked', probability: 0.9 }] },
      ],
      usage: { input_tokens: 12 },
    });
  });
});

describe('protocol-standard fields', () => {

  test('a typed choice collision is a serialization impossibility, not a content refusal', () => {
    const parsed = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: 'x',
      questions: [{ type: 'choice', name: 'q', instructions: 'i', choices: [{ value: true }, { value: 'true' }] }],
    });
    // It cannot be lowered to System One, whose option keys are strings.
    expect(() => serializeDecisionRequest('typesafe-systemone', 'raw', parsed.request)).toThrow();
  });
});

describe('image evidence', () => {
  const imageRequest = {
    model: 'm',
    input: [{
      role: 'user', content: [
        { type: 'input_text', text: 'Inspect this.' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
      ],
    }],
    questions: [{ type: 'predicate', name: 'damaged', instructions: 'Is it damaged?' }],
  };

  test('lowers image parts into System One assets', () => {
    const parsed = parseDecisionRequest('openai-decisions', imageRequest);
    const wire = serializeDecisionRequest('typesafe-systemone', 'raw', parsed.request) as {
      state: unknown; assets: Record<string, { format: string; data_base64: string }>;
    };
    expect(wire.assets).toEqual({ 'image-0': { type: 'image', format: 'png', data_base64: 'AAAA' } });
    expect(wire.state).toEqual(['Inspect this.', 'image-0']);

    const jpegParsed = parseDecisionRequest('openai-decisions', {
      ...imageRequest,
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,BBBB' }] }],
    });
    const jpegWire = serializeDecisionRequest('typesafe-systemone', 'raw', jpegParsed.request) as {
      assets: Record<string, { type: string; format: string; data_base64: string }>;
    };
    expect(jpegWire.assets).toEqual({ 'image-0': { type: 'image', format: 'jpeg', data_base64: 'BBBB' } });
  });
});

describe('System One multipart ingress and embedded asset references', () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00]);
  const JPEG_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
  const PNG_B64 = encodeBase64(PNG_BYTES);
  const JPEG_B64 = encodeBase64(JPEG_BYTES);

  const requestPart = (body: Record<string, unknown>, contentType?: string): HttpMultipartPart => ({
    name: 'request',
    ...(contentType === undefined ? {} : { contentType }),
    value: JSON.stringify(body),
  });

  test('materializes multipart image parts into base64 assets and lifts embedded references across dialects', async () => {
    const parsed = await parseSystemOneMultipartRequest([
      requestPart({
        model: 'microsoft-decision-1-1',
        state: 'Compare <image:door> with <image:badge>.',
        assets: {
          '<image:door>': { type: 'image', part: 'asset-0', data_base64: 'ignored-when-part-present' },
          '<image:badge>': { type: 'image', part: 'asset-1' },
          '<image:inline>': { type: 'image', format: 'png', data_base64: 'AAAA' },
        },
        questions: {
          match: { type: 'noul', instructions: 'Does it match <image:inline>?' },
        },
      }, 'application/json; charset=utf-8'),
      {
        name: 'asset-0',
        contentType: 'image/png',
        value: { name: 'asset-0', mediaType: 'image/png', bytes: PNG_BYTES },
      },
      // Omitted Content-Type and omitted filename on a raw JPEG upload.
      {
        name: 'asset-1',
        value: { name: '', mediaType: 'application/octet-stream', bytes: JPEG_BYTES },
      },
    ]);

    expect(parsed.model).toBe('microsoft-decision-1-1');
    expect(serializeDecisionRequest('typesafe-systemone', 'raw-ms', parsed.request)).toEqual({
      model: 'raw-ms',
      state: 'Compare <image:door> with <image:badge>.',
      assets: {
        '<image:door>': { type: 'image', format: 'png', data_base64: PNG_B64 },
        '<image:badge>': { type: 'image', format: 'jpeg', data_base64: JPEG_B64 },
        '<image:inline>': { type: 'image', format: 'png', data_base64: 'AAAA' },
      },
      questions: {
        match: { type: 'noul', instructions: 'Does it match <image:inline>?' },
      },
    });
    expect(serializeDecisionRequest('openai-decisions', 'gpt-6-luna', parsed.request)).toEqual({
      model: 'gpt-6-luna',
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'Compare ' },
          { type: 'input_image', image_url: `data:image/png;base64,${PNG_B64}` },
          { type: 'input_text', text: ' with ' },
          { type: 'input_image', image_url: `data:image/jpeg;base64,${JPEG_B64}` },
          { type: 'input_text', text: '.' },
        ],
      }],
      questions: [{
        type: 'predicate',
        name: 'match',
        instructions: [
          { type: 'input_text', text: 'Does it match ' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          { type: 'input_text', text: '?' },
        ],
      }],
    });
  });

  test('sniffs LazyUploadedFile image headers via ranged reads and preserves LazyText across all decision dialects', async () => {
    const blobs = new Map<string, Uint8Array>();
    const largePng = new Uint8Array(256);
    largePng.set(PNG_BYTES, 0);
    for (let i = PNG_BYTES.byteLength; i < largePng.byteLength; i += 1) largePng[i] = i & 0xff;
    const largeJpeg = new Uint8Array(256);
    largeJpeg.set(JPEG_BYTES, 0);
    for (let i = JPEG_BYTES.byteLength; i < largeJpeg.byteLength; i += 1) largeJpeg[i] = (i * 7) & 0xff;

    const reqBytes = new TextEncoder().encode(JSON.stringify({
      model: 'microsoft-decision-1-1',
      state: 'Compare <image:door> with <image:badge>.',
      assets: {
        '<image:door>': { type: 'image', part: 'asset-0' },
        '<image:badge>': { type: 'image', part: 'asset-1' },
      },
      questions: {
        match: { type: 'noul', instructions: 'Do they match?' },
      },
    }));

    blobs.set('req.bin', reqBytes);
    blobs.set('png.bin', largePng);
    blobs.set('jpg.bin', largeJpeg);

    const makeLazyBinary = (fileKey: string, bytes: Uint8Array): LazyText => {
      const textByteLength = Math.ceil(bytes.byteLength / 3) * 4;
      const value = createLazyText([{
        kind: 'blob',
        blob: {
          fileKey,
          encoding: 'base64-binary',
          rawByteLength: bytes.byteLength,
          textByteLength,
          jsonEscapedByteLength: textByteLength,
        },
      }]);
      if (!isLazyText(value)) throw new Error('expected LazyText');
      return value;
    };

    const getCalls: Array<{ readonly key: string; readonly range: LazyTextBlobByteRange | undefined }> = [];
    const blobStore: LazyTextBlobStore = {
      async get(key, range) {
        getCalls.push({ key, range });
        const raw = blobs.get(key) ?? null;
        if (raw === null || range === undefined) return raw;
        return raw.subarray(range.offset, range.offset + range.length);
      },
      async getStream(key) {
        const raw = blobs.get(key) ?? null;
        if (raw === null) return null;
        return new ReadableStream({
          start(controller) {
            controller.enqueue(raw);
            controller.close();
          },
        });
      },
    };

    const parsed = await parseSystemOneMultipartRequest([
      {
        name: 'request',
        contentType: 'application/json',
        value: { name: 'request.json', mediaType: 'application/json', lazyBase64: makeLazyBinary('req.bin', reqBytes), byteLength: reqBytes.byteLength },
      },
      {
        name: 'asset-0',
        contentType: 'image/png',
        value: { name: 'door.png', mediaType: 'image/png', lazyBase64: makeLazyBinary('png.bin', largePng), byteLength: largePng.byteLength },
      },
      {
        name: 'asset-1',
        value: { name: '', mediaType: 'application/octet-stream', lazyBase64: makeLazyBinary('jpg.bin', largeJpeg), byteLength: largeJpeg.byteLength },
      },
    ], blobStore);

    expect(getCalls).toEqual([
      { key: 'req.bin', range: undefined },
      { key: 'png.bin', range: { offset: 0, length: 8 } },
      { key: 'jpg.bin', range: { offset: 0, length: 8 } },
    ]);

    const sysWire = serializeDecisionRequest('typesafe-systemone', 'raw-ms', parsed.request) as {
      assets: Record<string, { data_base64: unknown }>;
    };
    expect(isLazyText(sysWire.assets['<image:door>']!.data_base64)).toBe(true);
    expect(isLazyText(sysWire.assets['<image:badge>']!.data_base64)).toBe(true);
    expect(await unspillAllLazyText(sysWire, blobStore)).toEqual({
      model: 'raw-ms',
      state: 'Compare <image:door> with <image:badge>.',
      assets: {
        '<image:door>': { type: 'image', format: 'png', data_base64: encodeBase64(largePng) },
        '<image:badge>': { type: 'image', format: 'jpeg', data_base64: encodeBase64(largeJpeg) },
      },
      questions: {
        match: { type: 'noul', instructions: 'Do they match?' },
      },
    });

    const openaiWire = serializeDecisionRequest('openai-decisions', 'gpt-6-luna', parsed.request) as {
      input: [{ content: Array<{ type: string; image_url?: unknown }> }];
    };
    expect(isLazyText(openaiWire.input[0].content[1]!.image_url)).toBe(true);
    expect(isLazyText(openaiWire.input[0].content[3]!.image_url)).toBe(true);
    expect(await unspillAllLazyText(openaiWire, blobStore)).toEqual({
      model: 'gpt-6-luna',
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'Compare ' },
          { type: 'input_image', image_url: `data:image/png;base64,${encodeBase64(largePng)}` },
          { type: 'input_text', text: ' with ' },
          { type: 'input_image', image_url: `data:image/jpeg;base64,${encodeBase64(largeJpeg)}` },
          { type: 'input_text', text: '.' },
        ],
      }],
      questions: [{ type: 'predicate', name: 'match', instructions: 'Do they match?' }],
    });

    const geminiWire = serializeDecisionRequest('gemini-decisions', 'gemini-decision-1', parsed.request) as {
      input: Array<{ type: string; data?: unknown }>;
    };
    expect(isLazyText(geminiWire.input[1]!.data)).toBe(true);
    expect(isLazyText(geminiWire.input[3]!.data)).toBe(true);
    expect(await unspillAllLazyText(geminiWire, blobStore)).toEqual({
      model: 'gemini-decision-1',
      input: [
        { type: 'text', text: 'Compare ' },
        { type: 'image', data: encodeBase64(largePng), mime_type: 'image/png' },
        { type: 'text', text: ' with ' },
        { type: 'image', data: encodeBase64(largeJpeg), mime_type: 'image/jpeg' },
        { type: 'text', text: '.' },
      ],
      questions: { match: { type: 'noul', instructions: 'Do they match?' } },
    });
  });

  test('detects embedded asset references in criteria as uncarried across dialects', () => {
    const parsed = parseDecisionRequest('typesafe-systemone', {
      model: 'm',
      state: 'target',
      assets: { '[ref]': { type: 'image', format: 'png', data_base64: PNG_B64 } },
      questions: {
        q: {
          type: 'choice',
          instructions: 'Match?',
          criteria: { yes: 'Matches [ref] closely.', no: 'Does not match.' },
        },
      },
    });
    expect(parsed.request.uncarriedAssetReferences).toEqual([{ question: 'q', reference: '[ref]' }]);
    expect(decisionRequestIncompatibility('openai-decisions', parsed.request)).toContain('references the image asset "[ref]"');
  });

  test('enforces System One multipart rules and rejects part references on plain JSON requests', async () => {
    // Plain JSON request cannot reference a multipart part.
    expect(() => parseDecisionRequest('typesafe-systemone', {
      ...choiceRequest,
      assets: { photo: { type: 'image', part: 'asset-0' } },
    })).toThrow('requires a multipart/form-data request');

    // Request-only multipart without assets is valid.
    expect((await parseSystemOneMultipartRequest([requestPart(choiceRequest, 'application/json')])).model).toBe('microsoft-decision-1');

    // Empty or wrong first part name, or non-JSON request part content type.
    await expect(parseSystemOneMultipartRequest([])).rejects.toThrow('first part named "request"');
    await expect(parseSystemOneMultipartRequest([
      { name: 'asset-0', contentType: 'image/png', value: { name: 'a.png', mediaType: 'image/png', bytes: PNG_BYTES } },
      requestPart(choiceRequest, 'application/json'),
    ])).rejects.toThrow('first part must be named "request"');
    await expect(parseSystemOneMultipartRequest([requestPart(choiceRequest, 'text/plain')])).rejects.toThrow('application/json');

    // Duplicate part name, reserved name, disallowed explicit content type, and non-image bytes.
    await expect(parseSystemOneMultipartRequest([
      requestPart({ ...choiceRequest, assets: { a: { part: 'p1' } } }),
      { name: 'p1', contentType: 'image/png', value: { name: 'a.png', mediaType: 'image/png', bytes: PNG_BYTES } },
      { name: 'p1', contentType: 'image/png', value: { name: 'b.png', mediaType: 'image/png', bytes: PNG_BYTES } },
    ])).rejects.toThrow('duplicated');
    await expect(parseSystemOneMultipartRequest([
      requestPart(choiceRequest),
      { name: 'request', contentType: 'image/png', value: { name: 'a.png', mediaType: 'image/png', bytes: PNG_BYTES } },
    ])).rejects.toThrow('reserved');
    await expect(parseSystemOneMultipartRequest([
      requestPart({ ...choiceRequest, assets: { a: { part: 'p1' } } }),
      { name: 'p1', contentType: 'text/plain', value: { name: 'a.png', mediaType: 'text/plain', bytes: PNG_BYTES } },
    ])).rejects.toThrow('unsupported content type');
    await expect(parseSystemOneMultipartRequest([
      requestPart({ ...choiceRequest, assets: { a: { part: 'p1' } } }),
      { name: 'p1', contentType: 'image/png', value: { name: 'a.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3, 4]) } },
    ])).rejects.toThrow('PNG or JPEG');

    // Missing, unused, and doubly-claimed parts.
    await expect(parseSystemOneMultipartRequest([
      requestPart({ ...choiceRequest, assets: { a: { part: 'missing' } } }),
    ])).rejects.toThrow('missing multipart part');
    await expect(parseSystemOneMultipartRequest([
      requestPart(choiceRequest),
      { name: 'orphan', contentType: 'image/png', value: { name: 'a.png', mediaType: 'image/png', bytes: PNG_BYTES } },
    ])).rejects.toThrow('not referenced by any asset');
    await expect(parseSystemOneMultipartRequest([
      requestPart({ ...choiceRequest, assets: { a: { part: 'p1' }, b: { part: 'p1' } } }),
      { name: 'p1', contentType: 'image/png', value: { name: 'a.png', mediaType: 'image/png', bytes: PNG_BYTES } },
    ])).rejects.toThrow('more than one asset');
  });
});

describe('refusal answers', () => {

  test('System One cannot express a refusal', () => {
    const response = parseDecisionResponse('openai-decisions', {
      answers: [{ type: 'refusal', name: 'private' }],
    });
    expect(() => renderDecisionResponse('typesafe-systemone', response)).toThrow();
  });
});

describe('decisionRequestIncompatibility', () => {
  test('accepts base64 png, jpeg, and jpg images for System One targets', () => {
    for (const imageUrl of [
      'data:image/png;base64,AAAA',
      'data:image/jpeg;base64,BBBB',
      'data:image/jpg;base64,CCCC',
    ]) {
      const parsed = parseDecisionRequest('openai-decisions', {
        model: 'm',
        input: [{ role: 'user', content: [{ type: 'input_image', image_url: imageUrl }] }],
        questions: [{
          type: 'predicate',
          name: 'damaged',
          instructions: [{ type: 'input_text', text: 'Inspect' }, { type: 'input_image', image_url: imageUrl }],
        }],
      });
      expect(decisionRequestIncompatibility('typesafe-systemone', parsed.request)).toBeNull();
      expect(decisionRequestIncompatibility('openai-decisions', parsed.request)).toBeNull();
      expect(() => serializeDecisionRequest('typesafe-systemone', 'raw', parsed.request)).not.toThrow();
    }
  });

  test('rejects http(s) image URLs and non-png/jpg data URLs on System One targets in state and instructions', () => {
    const httpState = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/photo.png' }] }],
      questions: [{ type: 'predicate', name: 'damaged', instructions: 'Is it damaged?' }],
    }).request;
    const httpReason = decisionRequestIncompatibility('typesafe-systemone', httpState);
    expect(httpReason).toContain('base64 data URL');
    expect(() => serializeDecisionRequest('typesafe-systemone', 'raw', httpState)).toThrow(httpReason!);
    expect(decisionRequestIncompatibility('openai-decisions', httpState)).toBeNull();

    const webpState = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/webp;base64,AAAA' }] }],
      questions: [{ type: 'predicate', name: 'damaged', instructions: 'Is it damaged?' }],
    }).request;
    const webpReason = decisionRequestIncompatibility('typesafe-systemone', webpState);
    expect(webpReason).toContain('png or jpg');
    expect(() => serializeDecisionRequest('typesafe-systemone', 'raw', webpState)).toThrow(webpReason!);
    expect(decisionRequestIncompatibility('openai-decisions', webpState)).toBeNull();

    const httpInstructions = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: 'evidence',
      questions: [{
        type: 'predicate',
        name: 'damaged',
        instructions: [
          { type: 'input_text', text: 'Compare against reference:' },
          { type: 'input_image', image_url: 'https://example.com/ref.png' },
        ],
      }],
    }).request;
    const instructionsReason = decisionRequestIncompatibility('typesafe-systemone', httpInstructions);
    expect(instructionsReason).toContain('base64 data URL');
    expect(() => serializeDecisionRequest('typesafe-systemone', 'raw', httpInstructions)).toThrow(instructionsReason!);
    expect(decisionRequestIncompatibility('openai-decisions', httpInstructions)).toBeNull();

    const jsonStateWithBadImage = {
      ...httpState,
      state: {
        kind: 'json' as const,
        value: { ref: 'img-0' },
        images: [{ type: 'image' as const, source: { data: 'AAAA', mimeType: 'image/gif' } }],
      },
    };
    const jsonReason = decisionRequestIncompatibility('typesafe-systemone', jsonStateWithBadImage);
    expect(jsonReason).toContain('png or jpg');
    expect(() => serializeDecisionRequest('typesafe-systemone', 'raw', jsonStateWithBadImage)).toThrow(jsonReason!);
  });

  test('rejects choice option label collisions on System One targets while keeping openai-decisions compatible', () => {
    const parsed = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: 'x',
      questions: [{ type: 'choice', name: 'q', instructions: 'i', choices: [{ value: true }, { value: 'true' }] }],
    });
    const reason = decisionRequestIncompatibility('typesafe-systemone', parsed.request);
    expect(reason).toContain('collapse to the same System One label');
    expect(() => serializeDecisionRequest('typesafe-systemone', 'raw', parsed.request)).toThrow(reason!);
    expect(decisionRequestIncompatibility('openai-decisions', parsed.request)).toBeNull();
  });

  test('reports openai-decisions and same-protocol targets as compatible', () => {
    const systemOne = parseDecisionRequest('typesafe-systemone', {
      ...choiceRequest,
      assets: { img: { type: 'image', format: 'webp', data_base64: 'AAAA' } },
      state: 'img',
    }).request;
    expect(decisionRequestIncompatibility('typesafe-systemone', systemOne)).toBeNull();
    expect(decisionRequestIncompatibility('openai-decisions', systemOne)).toBeNull();
  });
});

describe('number token fidelity', () => {
  test('a raw-number parse keeps a probability lexeme through a cross-dialect render', () => {
    const body = parseJSONWithRawNumbers('{"answers":{"q":{"type":"noul","noul":1.0}}}') as Record<string, unknown>;
    const response = parseDecisionResponse('typesafe-systemone', body);
    // The source wrote `1.0`; a plain JSON.parse would re-emit `1`.
    expect(JSON.stringify(renderDecisionResponse('openai-decisions', response))).toContain('"probability":1.0');
  });

});

describe('Gemini Decisions ingress', () => {
  const geminiRequest = {
    model: 'gemini-decision-1',
    input: 'The blue mug I ordered on Monday arrived cracked on Wednesday.',
    questions: {
      is_damaged: {
        type: 'noul',
        instructions: 'Did the item arrive damaged?',
        criteria: { true_description: 'The item is broken.', false_description: 'The item is intact.' },
      },
      queue: {
        type: 'choice',
        instructions: 'Which support queue should handle this message?',
        criteria: { billing: 'Payment, invoice, or refund questions.', replacements: '', general: 'Product questions.' },
      },
      severity: {
        type: 'score',
        instructions: 'How severe is the damage?',
        criteria: ['Cosmetic', 'Workaround available', 'Fully blocked'],
      },
    },
  };

  test('reads the documented request into the canonical form', () => {
    const { model, request } = parseDecisionRequest('gemini-decisions', geminiRequest);
    expect(model).toBe('gemini-decision-1');
    expect(request.sourceProtocol).toBe('gemini-decisions');
    expect(request.state).toEqual({ kind: 'text', value: 'The blue mug I ordered on Monday arrived cracked on Wednesday.' });
    expect(request.questions).toEqual([
      {
        type: 'noul',
        name: 'is_damaged',
        instructions: { kind: 'text', value: 'Did the item arrive damaged?' },
        criteria: { true: 'The item is broken.', false: 'The item is intact.' },
      },
      {
        type: 'choice',
        name: 'queue',
        instructions: { kind: 'text', value: 'Which support queue should handle this message?' },
        options: [
          { value: 'billing', description: 'Payment, invoice, or refund questions.' },
          { value: 'replacements' },
          { value: 'general', description: 'Product questions.' },
        ],
      },
      {
        type: 'score',
        name: 'severity',
        instructions: { kind: 'text', value: 'How severe is the damage?' },
        levels: [{ label: 'Cosmetic' }, { label: 'Workaround available' }, { label: 'Fully blocked' }],
      },
    ]);
  });

  test('joins adjacent text blocks and keeps every media block in order', () => {
    const parsed = parseDecisionRequest('gemini-decisions', {
      model: 'gemini-decision-1',
      input: [
        { type: 'text', text: 'Order ' },
        { type: 'text', text: '#8821\n' },
        { type: 'image', data: 'AAAA', mime_type: 'image/png' },
        { type: 'audio', uri: 'https://example.com/call.mp3', mime_type: 'audio/mpeg' },
        { type: 'video', uri: 'https://example.com/clip.mp4', mime_type: 'video/mp4' },
        { type: 'document', data: 'BBBB', mime_type: 'application/pdf' },
      ],
      questions: { q: { type: 'noul', instructions: [{ type: 'text', text: 'Is it ' }, { type: 'text', text: 'damaged?' }] } },
    });
    expect(parsed.request.state).toEqual({
      kind: 'parts',
      parts: [
        { type: 'text', text: 'Order #8821\n' },
        { type: 'image', source: { data: 'AAAA', mimeType: 'image/png' } },
        { type: 'audio', source: { uri: 'https://example.com/call.mp3' } },
        { type: 'video', source: { uri: 'https://example.com/clip.mp4' } },
        { type: 'document', source: { data: 'BBBB', mimeType: 'application/pdf' } },
      ],
    });
    expect(parsed.request.questions[0]!.instructions).toEqual({ kind: 'text', value: 'Is it damaged?' });
  });

  test('reads a single content block as input', () => {
    const parsed = parseDecisionRequest('gemini-decisions', {
      model: 'm',
      input: { type: 'text', text: 'only block' },
      questions: { q: { type: 'noul', instructions: 'i' } },
    });
    expect(parsed.request.state).toEqual({ kind: 'text', value: 'only block' });
  });

  test('enforces the documented key and count limits', () => {
    const noul = (instructions: unknown) => ({ type: 'noul', instructions });
    expect(() => parseDecisionRequest('gemini-decisions', { model: 'm', input: 'x', questions: { 'bad key': noul('i') } })).toThrow();
    expect(() => parseDecisionRequest('gemini-decisions', { model: 'm', input: 'x', questions: { q: { type: 'noul' } } })).toThrow();
    expect(() => parseDecisionRequest('gemini-decisions', {
      model: 'm',
      input: 'x',
      questions: { q: { type: 'choice', instructions: 'i', criteria: { ' lead': 'a', ok: 'b' } } },
    })).toThrow();
    expect(() => parseDecisionRequest('gemini-decisions', {
      model: 'm',
      input: 'x',
      questions: { q: { type: 'score', instructions: 'i', criteria: ['only one'] } },
    })).toThrow();

    const levels = Array.from({ length: 255 }, (_, index) => `level ${index}`);
    const wide = parseDecisionRequest('gemini-decisions', {
      model: 'm',
      input: 'x',
      questions: { q: { type: 'score', instructions: 'i', criteria: levels } },
    });
    expect(wide.request.questions[0]).toMatchObject({ levels: levels.map(label => ({ label })) });
    expect(() => parseDecisionRequest('gemini-decisions', {
      model: 'm',
      input: 'x',
      questions: { q: { type: 'score', instructions: 'i', criteria: [...levels, 'one too many'] } },
    })).toThrow();

    expect(() => parseDecisionRequest('gemini-decisions', { ...geminiRequest, stream: true })).toThrow();
    expect(() => parseDecisionRequest('gemini-decisions', { model: 'm', input: [{ type: 'thought', text: 'x' }], questions: { q: noul('i') } })).toThrow();
    expect(() => parseDecisionRequest('gemini-decisions', { model: 'm', input: '', questions: { q: noul('i') } })).toThrow();
    expect(() => parseDecisionRequest('gemini-decisions', { model: 'm', input: [{ type: 'image', data: 'AAAA' }], questions: { q: noul('i') } })).toThrow();
  });
});

describe('decision request serialization to Gemini', () => {

  test('the Gemini dialect maps a System One request onto input and question criteria', () => {
    const parsed = parseDecisionRequest('typesafe-systemone', {
      model: 'jev-1.13',
      state: { order: { id: '8821' } },
      questions: {
        is_bug: { type: 'noul', instructions: 'Is it a bug?', criteria: { true: 'It is a bug.' } },
        team: { type: 'choice', instructions: 'Team?', criteria: { billing: 'Charges', other: null } },
        severity: { type: 'score', instructions: 'Severity?', criteria: ['Low', 'High'] },
      },
    });
    expect(serializeDecisionRequest('gemini-decisions', 'gemini-decision-1', parsed.request)).toEqual({
      model: 'gemini-decision-1',
      input: { type: 'text', text: '{"order":{"id":"8821"}}' },
      questions: {
        is_bug: { type: 'noul', instructions: 'Is it a bug?', criteria: { true_description: 'It is a bug.' } },
        team: { type: 'choice', instructions: 'Team?', criteria: { billing: 'Charges', other: '' } },
        severity: { type: 'score', instructions: 'Severity?', criteria: ['Low', 'High'] },
      },
    });
  });

  test('the Gemini dialect renders OpenAI parts as content blocks and typed options as option IDs', () => {
    const parsed = parseDecisionRequest('openai-decisions', {
      model: 'gpt-6-luna',
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'Inspect this.' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
          { type: 'input_image', image_url: 'https://example.com/photo.png' },
          { type: 'input_json', data: { tier: 'Gold' } },
        ],
      }],
      questions: [
        { type: 'predicate', name: 'damaged', instructions: [{ type: 'input_text', text: 'Is it ' }, { type: 'input_text', text: 'damaged?' }] },
        { type: 'choice', name: 'flag', instructions: 'Flag?', choices: [{ value: true }, { value: 'other', description: 'Anything else.' }] },
      ],
    });
    expect(serializeDecisionRequest('gemini-decisions', 'gemini-decision-1', parsed.request)).toEqual({
      model: 'gemini-decision-1',
      input: [
        { type: 'text', text: 'Inspect this.' },
        { type: 'image', data: 'AAAA', mime_type: 'image/png' },
        { type: 'image', uri: 'https://example.com/photo.png' },
        { type: 'text', text: '{"tier":"Gold"}' },
      ],
      questions: {
        damaged: { type: 'noul', instructions: [{ type: 'text', text: 'Is it ' }, { type: 'text', text: 'damaged?' }] },
        flag: { type: 'choice', instructions: 'Flag?', criteria: { true: '', other: 'Anything else.' } },
      },
    });
  });
});

describe('decisionRequestIncompatibility across three dialects', () => {
  const geminiAudio = parseDecisionRequest('gemini-decisions', {
    model: 'm',
    input: [
      { type: 'text', text: 'Call recording.' },
      { type: 'audio', uri: 'https://example.com/call.mp3', mime_type: 'audio/mpeg' },
    ],
    questions: { q: { type: 'noul', instructions: 'Is the caller angry?' } },
  }).request;

  test('Gemini-only media stays on Gemini', () => {
    expect(decisionRequestIncompatibility('gemini-decisions', geminiAudio)).toBeNull();
    expect(decisionRequestIncompatibility('typesafe-systemone', geminiAudio)).toContain('audio evidence cannot reach a System One target');
    expect(decisionRequestIncompatibility('openai-decisions', geminiAudio)).toContain('audio evidence cannot reach an OpenAI Decisions target');
  });

  test('Gemini requires instructions and text-only question instructions', () => {
    const noInstructions = parseDecisionRequest('typesafe-systemone', {
      model: 'm',
      state: 's',
      questions: { q: { type: 'noul', criteria: { true: 'yes' } } },
    }).request;
    expect(decisionRequestIncompatibility('gemini-decisions', noInstructions)).toContain('no instructions');

    const imageInstructions = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: 'x',
      questions: [{
        type: 'predicate',
        name: 'q',
        instructions: [{ type: 'input_text', text: 'Compare:' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }],
      }],
    }).request;
    expect(decisionRequestIncompatibility('gemini-decisions', imageInstructions)).toContain('image instructions');
    expect(decisionRequestIncompatibility('openai-decisions', imageInstructions)).toBeNull();
  });

  test('a rubric wider than ten levels cannot reach OpenAI Decisions', () => {
    const parsed = parseDecisionRequest('gemini-decisions', {
      model: 'm',
      input: 'x',
      questions: { q: { type: 'score', instructions: 'i', criteria: Array.from({ length: 11 }, (_, index) => `level ${index}`) } },
    }).request;
    expect(decisionRequestIncompatibility('openai-decisions', parsed)).toContain('11 levels');
    expect(decisionRequestIncompatibility('typesafe-systemone', parsed)).toBeNull();
    expect(decisionRequestIncompatibility('gemini-decisions', parsed)).toBeNull();
  });

  test('a typed choice collision blocks both string-keyed dialects', () => {
    const parsed = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: 'x',
      questions: [{ type: 'choice', name: 'q', instructions: 'i', choices: [{ value: true }, { value: 'true' }] }],
    }).request;
    expect(decisionRequestIncompatibility('gemini-decisions', parsed)).toContain('collapse to the same Gemini option ID');
    expect(() => serializeDecisionRequest('gemini-decisions', 'raw', parsed)).toThrow();
  });
});

describe('decision response translation to and from Gemini', () => {
  const geminiBody = {
    answers: {
      is_damaged: { type: 'noul', noul: 0.99, confidence: 0.99 },
      queue: { type: 'choice', choice: 'billing', confidence: 0.93, probabilities: { billing: 0.95, other: 0.05 } },
      severity: {
        type: 'score',
        score: 1.1,
        confidence: 0.55,
        legend: { '0': 'Cosmetic', '2': 'Blocked' },
        probabilities: { '0': 0.1, '2': 0.9 },
      },
    },
    usage: { total_input_tokens: 1200, total_cached_tokens: 1000, total_output_tokens: 0, total_tokens: 1200 },
  };

  test('parses the Gemini answers map and its total_* usage', () => {
    const response = parseDecisionResponse('gemini-decisions', geminiBody);
    expect(response.answers).toEqual([
      { type: 'noul', name: 'is_damaged', noul: 0.99 },
      {
        type: 'choice',
        name: 'queue',
        choice: 'billing',
        confidence: 0.93,
        probabilities: [{ value: 'billing', probability: 0.95 }, { value: 'other', probability: 0.05 }],
      },
      {
        type: 'score',
        name: 'severity',
        score: 1.1,
        confidence: 0.55,
        probabilities: [{ value: 0, label: 'Cosmetic', probability: 0.1 }, { value: 2, label: 'Blocked', probability: 0.9 }],
        legend: { '0': 'Cosmetic', '2': 'Blocked' },
      },
    ]);
    expect(response.usage).toEqual({ inputTokens: 1200, cachedTokens: 1000, outputTokens: 0 });
  });

  test('renders a System One response for Gemini with the documented noul confidence', () => {
    const response = parseDecisionResponse('typesafe-systemone', {
      model: 'jev-1.13',
      answers: {
        is_bug: { type: 'noul', noul: 0.92 },
        team: { type: 'choice', choice: 'billing', confidence: 0.93, probabilities: { billing: 0.95, other: 0.05 } },
        sev: {
          type: 'score',
          score: 1.1,
          confidence: 0.55,
          probabilities: { '0': 0.1, '2': 0.9 },
          legend: { '0': 'Cosmetic', '2': 'Blocked' },
        },
      },
      usage: { input_tokens: 12, output_tokens: 1 },
    });
    expect(renderDecisionResponse('gemini-decisions', response)).toEqual({
      answers: {
        is_bug: { type: 'noul', noul: 0.92, confidence: 0.92 },
        team: { type: 'choice', choice: 'billing', confidence: 0.93, probabilities: { billing: 0.95, other: 0.05 } },
        sev: {
          type: 'score',
          score: 1.1,
          confidence: 0.55,
          probabilities: { '0': 0.1, '2': 0.9 },
          legend: { '0': 'Cosmetic', '2': 'Blocked' },
        },
      },
      usage: { total_input_tokens: 12, total_output_tokens: 1 },
    });
  });

  test('a blocked prompt is Gemini-only', () => {
    const blocked = parseDecisionResponse('gemini-decisions', {
      answers: {},
      prompt_feedback: { block_reason: 'safety', block_reason_message: 'Request blocked due to safety violations.' },
    });
    expect(blocked.blocked).toEqual({ reason: 'safety', message: 'Request blocked due to safety violations.' });
    expect(renderDecisionResponse('gemini-decisions', blocked)).toEqual({
      answers: {},
      prompt_feedback: { block_reason: 'safety', block_reason_message: 'Request blocked due to safety violations.' },
    });
    expect(() => renderDecisionResponse('typesafe-systemone', blocked)).toThrow();
    expect(() => renderDecisionResponse('openai-decisions', blocked)).toThrow();
  });

  test('Gemini cannot express a refusal', () => {
    const response = parseDecisionResponse('openai-decisions', { answers: [{ type: 'refusal', name: 'private' }] });
    expect(() => renderDecisionResponse('gemini-decisions', response)).toThrow();
  });

  test('a raw-number parse keeps a probability lexeme through a Gemini render', () => {
    const body = parseJSONWithRawNumbers('{"answers":{"q":{"type":"noul","noul":1.0,"confidence":1.0}}}') as Record<string, unknown>;
    const response = parseDecisionResponse('gemini-decisions', body);
    expect(JSON.stringify(renderDecisionResponse('gemini-decisions', response))).toContain('"noul":1.0');
  });
});

describe('cross-dialect fidelity', () => {
  test('a System One image instruction is a content mix for OpenAI and inexpressible for Gemini', () => {
    const request = parseDecisionRequest('typesafe-systemone', {
      model: 'm',
      state: 'hello',
      assets: { photo: { type: 'image', format: 'png', data_base64: 'AAAA' } },
      questions: { q: { type: 'noul', instructions: 'photo' } },
    }).request;
    expect(decisionRequestIncompatibility('gemini-decisions', request)).toContain('image instructions');
    expect(serializeDecisionRequest('openai-decisions', 'raw', request)).toMatchObject({
      questions: [{ type: 'predicate', name: 'q', instructions: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }],
    });
  });

  test('a System One asset referenced from criteria cannot leave System One', () => {
    const request = parseDecisionRequest('typesafe-systemone', {
      model: 'm',
      state: 'hello',
      assets: { thumb: { type: 'image', format: 'png', data_base64: 'AAAA' } },
      questions: { q: { type: 'choice', instructions: 'Which?', criteria: { up: 'thumb', down: 'no' } } },
    }).request;
    expect(request.uncarriedAssetReferences).toEqual([{ question: 'q', reference: 'thumb' }]);
    expect(decisionRequestIncompatibility('typesafe-systemone', request)).toBeNull();
    expect(decisionRequestIncompatibility('openai-decisions', request)).toContain('references the image asset "thumb"');
    expect(decisionRequestIncompatibility('gemini-decisions', request)).toContain('references the image asset "thumb"');
  });

  test('a structured System One instruction reaches OpenAI as its JSON text', () => {
    const request = parseDecisionRequest('typesafe-systemone', {
      model: 'm',
      state: 's',
      questions: { q: { type: 'noul', instructions: { rule: 'be strict' } } },
    }).request;
    expect(serializeDecisionRequest('openai-decisions', 'raw', request)).toMatchObject({
      questions: [{ type: 'predicate', name: 'q', instructions: '{"rule":"be strict"}' }],
    });
  });

  test('noul criteria cannot reach OpenAI Decisions', () => {
    const request = parseDecisionRequest('gemini-decisions', {
      model: 'm',
      input: 'x',
      questions: { q: { type: 'noul', instructions: 'Is it a defect?', criteria: { true_description: 'broken', false_description: 'preference' } } },
    }).request;
    expect(decisionRequestIncompatibility('openai-decisions', request)).toContain('defines noul criteria');
    expect(decisionRequestIncompatibility('typesafe-systemone', request)).toBeNull();
  });

  test('an OpenAI level description travels with its label as a structured level', () => {
    const request = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: 'x',
      questions: [{ type: 'score', name: 'sev', instructions: 'How severe?', levels: [{ label: 'low', description: 'nothing happens' }, { label: 'high' }] }],
    }).request;
    expect(serializeDecisionRequest('typesafe-systemone', 'raw', request)).toMatchObject({
      questions: { sev: { criteria: [{ label: 'low', description: 'nothing happens' }, 'high'] } },
    });
    expect(serializeDecisionRequest('gemini-decisions', 'raw', request)).toMatchObject({
      questions: { sev: { criteria: ['{"label":"low","description":"nothing happens"}', 'high'] } },
    });
  });

  test('a parameterized data URL keeps its media type and a non-base64 one is refused', () => {
    const request = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;charset=utf-8;base64,AAAA' }] }],
      questions: [{ type: 'predicate', name: 'q', instructions: 'i' }],
    }).request;
    expect(serializeDecisionRequest('gemini-decisions', 'raw', request)).toMatchObject({
      input: [{ type: 'image', data: 'AAAA', mime_type: 'image/png' }],
    });
    expect(() => parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png,raw' }] }],
      questions: [{ type: 'predicate', name: 'q', instructions: 'i' }],
    })).toThrow();
  });

  test('a non-HTTP image URI cannot reach a Gemini target', () => {
    const request = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'gs://bucket/photo.png' }] }],
      questions: [{ type: 'predicate', name: 'q', instructions: 'i' }],
    }).request;
    expect(decisionRequestIncompatibility('gemini-decisions', request)).toContain('cannot reach a Gemini Decisions target');
  });

  test('the Gemini target applies the key and non-empty rules Gemini enforces', () => {
    const incompatibility = (request: unknown) =>
      decisionRequestIncompatibility('gemini-decisions', parseDecisionRequest('typesafe-systemone', request).request);
    expect(incompatibility({ model: 'm', state: 's', questions: { 'Is it damaged?': { type: 'noul', instructions: 'i' } } })).toContain('is not a Gemini question key');
    expect(incompatibility({ model: 'm', state: 's', questions: { q: { type: 'choice', instructions: 'i', criteria: { ' lead': 'a', ok: 'b' } } } })).toContain('is not a Gemini option ID');
    expect(incompatibility({ model: 'm', state: 's', questions: { q: { type: 'score', instructions: 'i', criteria: ['', 'high'] } } })).toContain('empty level');
    expect(incompatibility({ model: 'm', state: '', questions: { q: { type: 'noul', instructions: 'i' } } })).toContain('empty text input');
  });

  test('an option or answer keyed __proto__ survives every dialect', () => {
    const request = parseDecisionRequest('openai-decisions', {
      model: 'm',
      input: 'x',
      questions: [{ type: 'choice', name: 'q', instructions: 'i', choices: [{ value: '__proto__', description: 'a' }, { value: 'b', description: 'c' }] }],
    }).request;
    for (const protocol of ['typesafe-systemone', 'gemini-decisions'] as const) {
      const wire = serializeDecisionRequest(protocol, 'raw', request) as { questions: { q: { criteria: object } } };
      expect(Object.keys(wire.questions.q.criteria)).toEqual(['__proto__', 'b']);
    }

    const body = parseJSONWithRawNumbers('{"answers":{"__proto__":{"type":"noul","noul":0.5,"confidence":0.5},"q":{"type":"noul","noul":0.5,"confidence":0.5}}}') as Record<string, unknown>;
    const answers = renderDecisionResponse('typesafe-systemone', parseDecisionResponse('gemini-decisions', body)).answers as object;
    expect(Object.keys(answers)).toEqual(['__proto__', 'q']);
  });

  test('a probability map keeps every source number token and rejects a non-number', () => {
    const body = parseJSONWithRawNumbers('{"answers":{"sev":{"type":"score","score":1.10,"confidence":0.55,"legend":{"0":"a","1":"b"},"probabilities":{"0":0.0,"1":1.0}}}}') as Record<string, unknown>;
    const response = parseDecisionResponse('gemini-decisions', body);
    expect(JSON.stringify(renderDecisionResponse('typesafe-systemone', response))).toContain('"probabilities":{"0":0.0,"1":1.0}');
    expect(JSON.stringify(renderDecisionResponse('openai-decisions', response)))
      .toContain('"probabilities":[{"value":0,"label":"a","probability":0.0},{"value":1,"label":"b","probability":1.0}]');
    expect(() => parseDecisionResponse('gemini-decisions', {
      answers: { q: { type: 'choice', choice: 'a', confidence: 0.5, probabilities: { a: 'x' } } },
    })).toThrow();
  });

  test('a Gemini score answer must carry its legend', () => {
    const score = { type: 'score', score: 1, confidence: 0.5, probabilities: { '0': 1 } };
    expect(() => parseDecisionResponse('gemini-decisions', { answers: { q: score } })).toThrow();
    expect(parseDecisionResponse('typesafe-systemone', { answers: { q: score } }).answers).toHaveLength(1);
  });

  test('the derived noul confidence is the decimal complement', () => {
    const response = parseDecisionResponse('typesafe-systemone', { answers: { q: { type: 'noul', noul: 0.07 } } });
    expect(renderDecisionResponse('gemini-decisions', response)).toEqual({
      answers: { q: { type: 'noul', noul: 0.07, confidence: 0.93 } },
    });
  });

  test('a blocked prompt cannot carry answers', () => {
    expect(() => parseDecisionResponse('gemini-decisions', {
      answers: { q: { type: 'noul', noul: 0.5, confidence: 0.5 } },
      prompt_feedback: { block_reason: 'safety' },
    })).toThrow();
  });

  test('each dialect reads only its own usage names, and System One keeps its cached details', () => {
    expect(parseDecisionResponse('typesafe-systemone', { answers: {}, usage: { total_input_tokens: 5 } }).usage).toEqual({});
    expect(parseDecisionResponse('gemini-decisions', { answers: {}, usage: { input_tokens: 5 } }).usage).toEqual({});
    expect(parseDecisionResponse('typesafe-systemone', {
      answers: {},
      usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 100 }, output_tokens: 1 },
    }).usage).toEqual({ inputTokens: 1200, cachedTokens: 1000, cacheWriteTokens: 100, outputTokens: 1 });
  });

  test('the derived noul confidence stays finite for an extremely small probability', () => {
    const response = parseDecisionResponse('typesafe-systemone', { answers: { q: { type: 'noul', noul: 1e-320 } } });
    expect(renderDecisionResponse('gemini-decisions', response)).toEqual({
      answers: { q: { type: 'noul', noul: 1e-320, confidence: 1 } },
    });
  });
});
