import { describe, expect, expectTypeOf, test, vi } from 'vitest';

import {
  createInlineOpenAIResponsesPayloadStage,
  createInlineOpenAIResponsesPayloadWhenStage,
  protocolOpSpaces,
  upstreamSpace,
  type OpenAIResponsesAction,
} from '../../../src/index.ts';
import { runPipeline, stubUpstreamServices } from '../helpers.ts';
import {
  compose,
  defineTerminal,
  required,
} from '@floway-dev/pipeline';
import {
  createLazyText,
  encodeHex,
  isLazyText,
  lazy,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

const makeStore = (): { readonly store: LazyTextBlobStore; readonly put: (key: string, bytes: Uint8Array) => void } => {
  const entries = new Map<string, Uint8Array>();
  return {
    store: { get: async key => entries.get(key) ?? null },
    put: (key, bytes) => { entries.set(key, bytes); },
  };
};

const makeLazyText = async (put: (key: string, bytes: Uint8Array) => void, key: string, body: string): Promise<TextValue> => {
  const bytes = new TextEncoder().encode(body);
  const sha256 = encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  put(key, bytes);
  return lazy`prefix:${createLazyText([{
    kind: 'blob',
    blob: {
      fileKey: key,
      encoding: 'utf8',
      rawByteLength: bytes.byteLength,
      textByteLength: bytes.byteLength,
      jsonEscapedByteLength: bytes.byteLength,
      sha256,
      jsonEscapedPolyHash: { hash: 1n, byteLength: bytes.byteLength },
    },
  }])}`;
};

describe('inline OpenAI Responses payload stages', () => {
  test('createInlineOpenAIResponsesPayloadWhenStage inlines req.payload only when `when` matches', async () => {
    const { store: fileStore, put } = makeStore();
    const getSpy = vi.spyOn(fileStore, 'get');
    const lazyContent = await makeLazyText(put, 'lazy-stage-1', 'hello-compact');

    const observed: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const pipeline = compose({
      name: 'test:inline-lazy-when',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: { payload: required, action: required },
      response: {},
      stages: [
        createInlineOpenAIResponsesPayloadWhenStage({
          name: 'test:inline-compact-only',
          when: req => req.action === 'compact',
        }),
        defineTerminal({
          name: 'test:capture',
          request: { payload: required<CanonicalOpenAIResponsesPayload<TextValue>>() },
          response: {},
          execute: async req => {
            observed.push(req.payload);
            return {};
          },
        }),
      ],
    });

    const payload: CanonicalOpenAIResponsesPayload<TextValue> = {
      input: [{ type: 'message', role: 'user', content: lazyContent }],
    };

    // Skips when predicate is false: keeps LazyText untouched and makes zero FileStore reads.
    await runPipeline(
      pipeline,
      { payload, action: 'generate' satisfies OpenAIResponsesAction },
      stubUpstreamServices({ fileStore }),
    );
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(observed[0]).toBe(payload);
    expect(observed[0]?.input[0]?.type === 'message' && isLazyText(observed[0].input[0].content)).toBe(true);

    // Inlines when predicate is true.
    await runPipeline(
      pipeline,
      { payload, action: 'compact' satisfies OpenAIResponsesAction },
      stubUpstreamServices({ fileStore }),
    );
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(observed[1]).toEqual({
      input: [{ type: 'message', role: 'user', content: 'prefix:hello-compact' }],
    });
  });

  test('createInlineOpenAIResponsesPayloadStage updates both payload and inlinedPayload to the same pure-string reference', async () => {
    const { store: fileStore, put } = makeStore();
    const lazyContent = await makeLazyText(put, 'lazy-stage-2', 'hello-inlined');

    let capturedPayload: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
    let capturedInlined: CanonicalOpenAIResponsesPayload | undefined;

    const pipeline = compose({
      name: 'test:inline-lazy-all',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: { payload: required },
      response: {},
      stages: [
        createInlineOpenAIResponsesPayloadStage('test:inline-all'),
        defineTerminal({
          name: 'test:capture-inlined',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
            inlinedPayload: required<CanonicalOpenAIResponsesPayload>(),
          },
          response: {},
          execute: async req => {
            expectTypeOf(req.inlinedPayload).toEqualTypeOf<CanonicalOpenAIResponsesPayload>();
            capturedPayload = req.payload;
            capturedInlined = req.inlinedPayload;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      { payload: { input: [{ type: 'message', role: 'user', content: lazyContent }] } },
      stubUpstreamServices({ fileStore }),
    );
    expect(capturedInlined).toEqual({
      input: [{ type: 'message', role: 'user', content: 'prefix:hello-inlined' }],
    });
    expect(capturedPayload).toBe(capturedInlined);

    await expect(runPipeline(
      pipeline,
      { payload: { input: [{ type: 'message', role: 'user', content: lazyContent }] } },
      stubUpstreamServices(),
    )).rejects.toThrow('Cannot inline LazyText without a fileStore');
  });
});
