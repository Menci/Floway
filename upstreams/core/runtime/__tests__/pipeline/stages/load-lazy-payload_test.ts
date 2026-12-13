import { describe, expect, expectTypeOf, test, vi } from 'vitest';

import {
  createLoadLazyPayloadStage,
  protocolOpSpaces,
  upstreamSpace,
  type OpenAIResponsesAction,
} from '../../../src/index.ts';
import { runPipeline, stubUpstreamServices } from '../helpers.ts';
import {
  compose,
  defineSpace,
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
    store: {
      get: async key => entries.get(key) ?? null,
      getStream: async key => {
        const bytes = entries.get(key);
        if (bytes === undefined) return null;
        let remaining: Uint8Array | null = bytes.slice();
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (remaining !== null && remaining.byteLength > 0) controller.enqueue(remaining);
            remaining = null;
            controller.close();
          },
          cancel() {
            remaining = null;
          },
        }, { highWaterMark: 0 });
      },
    },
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

describe('createLoadLazyPayloadStage', () => {
  test('loads req.payload in place only when `when` matches', async () => {
    const { store: fileStore, put } = makeStore();
    const getSpy = vi.spyOn(fileStore, 'get');
    const lazyContent = await makeLazyText(put, 'lazy-stage-1', 'hello-compact');

    const observed: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const pipeline = compose({
      name: 'test:load-lazy-when',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: { payload: required, action: required },
      response: {},
      stages: [
        createLoadLazyPayloadStage({
          name: 'test:load-compact-only',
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

    // Loads when predicate is true.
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

  test('loads req.payload into a typed pure-string target slot when `into` is specified', async () => {
    const { store: fileStore, put } = makeStore();
    const lazyContent = await makeLazyText(put, 'lazy-stage-2', 'hello-into');

    const targetSpace = defineSpace<{ 'test.loaded': CanonicalOpenAIResponsesPayload }, Record<never, never>>();
    let captured: CanonicalOpenAIResponsesPayload | undefined;

    const pipeline = compose({
      name: 'test:load-lazy-into',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses, targetSpace],
      request: { payload: required },
      response: {},
      stages: [
        createLoadLazyPayloadStage({
          name: 'test:load-into-slot',
          into: 'test.loaded',
        }),
        defineTerminal({
          name: 'test:capture-loaded',
          request: { 'test.loaded': required<CanonicalOpenAIResponsesPayload>() },
          response: {},
          execute: async req => {
            expectTypeOf(req['test.loaded']).toEqualTypeOf<CanonicalOpenAIResponsesPayload>();
            captured = req['test.loaded'];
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
    expect(captured).toEqual({
      input: [{ type: 'message', role: 'user', content: 'prefix:hello-into' }],
    });

    await expect(runPipeline(
      pipeline,
      { payload: { input: [{ type: 'message', role: 'user', content: lazyContent }] } },
      stubUpstreamServices(),
    )).rejects.toThrow('Cannot load LazyText without a fileStore');
  });
});
