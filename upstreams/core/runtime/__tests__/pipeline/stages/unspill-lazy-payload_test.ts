import { describe, expect, expectTypeOf, test } from 'vitest';

import {
  createUnspillPayloadStage,
  protocolOpSpaces,
  upstreamSpace,
} from '../../../src/index.ts';
import { runPipeline, stubUpstreamServices } from '../helpers.ts';
import {
  compose,
  defineTerminal,
  required,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import {
  createLazyText,
  encodeHex,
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

describe('createUnspillPayloadStage', () => {
  test('unspills openaiResponses payload into both payload and payload.unspilled with the same reference', async () => {
    const { store: fileStore, put } = makeStore();
    const lazyContent = await makeLazyText(put, 'lazy-stage-responses', 'hello-unspilled');

    let capturedPayload: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
    let capturedUnspilled: CanonicalOpenAIResponsesPayload | undefined;

    const pipeline = compose({
      name: 'test:unspill-responses',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: { payload: required },
      response: {},
      stages: [
        createUnspillPayloadStage('openaiResponses', 'test:unspill-responses-stage'),
        defineTerminal({
          name: 'test:capture-unspilled',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
            'payload.unspilled': required<CanonicalOpenAIResponsesPayload>(),
          },
          response: {},
          execute: async req => {
            expectTypeOf(req['payload.unspilled']).toEqualTypeOf<CanonicalOpenAIResponsesPayload>();
            capturedPayload = req.payload;
            capturedUnspilled = req['payload.unspilled'];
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
    expect(capturedUnspilled).toEqual({
      input: [{ type: 'message', role: 'user', content: 'prefix:hello-unspilled' }],
    });
    expect(capturedPayload).toBe(capturedUnspilled);

    await expect(runPipeline(
      pipeline,
      { payload: { input: [{ type: 'message', role: 'user', content: lazyContent }] } },
      stubUpstreamServices(),
    )).rejects.toThrow('Cannot unspill LazyText without a fileStore');
  });

  test('unspills anthropicMessages payload into both payload and payload.unspilled with the same reference', async () => {
    const { store: fileStore, put } = makeStore();
    const lazyContent = await makeLazyText(put, 'lazy-stage-anthropic', 'hello-anthropic');

    let capturedPayload: AnthropicMessagesPayloadEx<TextValue> | undefined;
    let capturedUnspilled: AnthropicMessagesPayloadEx | undefined;

    const pipeline = compose({
      name: 'test:unspill-anthropic',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
      request: { payload: required },
      response: {},
      stages: [
        createUnspillPayloadStage('anthropicMessages', 'test:unspill-anthropic-stage'),
        defineTerminal({
          name: 'test:capture-anthropic-unspilled',
          request: {
            payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
            'payload.unspilled': required<AnthropicMessagesPayloadEx>(),
          },
          response: {},
          execute: async req => {
            expectTypeOf(req['payload.unspilled']).toEqualTypeOf<AnthropicMessagesPayloadEx>();
            capturedPayload = req.payload;
            capturedUnspilled = req['payload.unspilled'];
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        payload: {
          max_tokens: 1024,
          messages: [{ role: 'user', content: lazyContent }],
        },
      },
      stubUpstreamServices({ fileStore }),
    );
    expect(capturedUnspilled).toEqual({
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'prefix:hello-anthropic' }],
    });
    expect(capturedPayload).toBe(capturedUnspilled);
  });
});
