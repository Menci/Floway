import { describe, expect, test } from 'vitest';

import { chatgptFactsFor } from '../../../src/pipelines/common/facts.ts';
import { createAuthorizeAndRetryStage } from '../../../src/pipelines/common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../../src/pipelines/common/stages/authorize.ts';
import { stripHeaders } from '../../../src/pipelines/common/stages/strip-headers.ts';
import { openAIImagesEditsDial } from '../../../src/pipelines/image/openai-images-edits/stages/dial.ts';
import {
  createChatGPTHarness,
  decodeBodyJson,
  DEFAULT_UPSTREAM,
  IMAGE_MODEL,
  runPipeline,
} from '../helpers.ts';
import type { Fetcher, HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, type Result } from '@floway-dev/pipeline';
import type { OpenAIImagesEditsPayload, OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, RESPONSE_CANARY_KEY } from '@floway-dev/test-utils';
import {
  httpTerminal,
  type ProtocolStreamError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const uploadPayload = (parameters: OpenAIImagesEditsPayload['parameters']): OpenAIImagesEditsPayload => ({
  parameters,
  images: [{ type: 'upload', file: { name: 'image.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2]) } }],
});

describe('ChatGPT openaiImagesEdits pipeline', () => {
  test('encodes uploads as Codex JSON data URLs, forwards image headers, and preserves response canary', async () => {
    const harness = createChatGPTHarness();
    const transport: Fetcher = async (url, init) => {
      expect(url).toBe('https://chatgpt.com/backend-api/codex/images/edits');
      const headers = new Headers(init.headers);
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('originator')).toBe('caller');
      expect(headers.get('x-codex-image-turn-id')).toBe('image-turn');
      expect(decodeBodyJson(init.body)).toEqual({
        prompt: 'Edit',
        model: 'gpt-image-2',
        images: [{ image_url: 'data:image/png;base64,AQI=' }],
      });
      return Response.json({ created: 1, data: [] });
    };

    const canary = createResponseCanary(chatgptFactsFor<'openaiImagesEdits'>());
    const wrapped = canary.space.compose('test.imagesEdits.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiImagesEdits'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
        [RESPONSE_CANARY_KEY]: optional<symbol>(),
      },
      stages: [
        stripHeaders,
        createAuthorizeStage<'openaiImagesEdits'>(harness.service, { images: true }),
        openAIImagesEditsDial,
        createAuthorizeAndRetryStage(harness.service, { images: true }),
        canary.inject,
      ],
      ending: httpTerminal,
    });

    const detached: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { detached.push(work); } });
    try {
      const call = host.run(asEntry(wrapped), {
        'http.headers': [['originator', 'caller'], ['x-codex-image-turn-id', 'image-turn']],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: uploadPayload({ prompt: 'Edit' }),
      }, { services: createTestUpstreamServices(transport) });
      const answer = await call;
      assertResponseCanary(answer, canary.token);
      expect(answer.outcome).toEqual({ kind: 'result', result: { created: 1, data: [] } });
      host.discard(call);
    } finally {
      host.close();
    }
    await Promise.all(detached);
  });

  test('decides stream vs result strictly from requested stream parameter, never sniffing content-type', async () => {
    const harness = createChatGPTHarness();

    // Non-streaming edits request with 200 text/event-stream -> must NOT sniff into stream!
    const nonStream = await runPipeline(
      harness.pipelines.openaiImagesEdits,
      {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: uploadPayload({ prompt: 'Edit' }),
      },
      async () => new Response('event: image_edit.completed\ndata: {"type":"image_edit.completed"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    await Promise.all(nonStream.detached);
    expect(nonStream.answer.http?.status).toBe(502);
    expect(nonStream.answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });

    // Streaming edits request ("true" string form from multipart) -> parses stream!
    const events: Result<OpenAIImagesStreamItem, ProtocolStreamError>[] = [];
    const streaming = await runPipeline(
      harness.pipelines.openaiImagesEdits,
      {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: uploadPayload({ prompt: 'Edit', stream: 'true' }),
      },
      async () => new Response('event: image_edit.completed\ndata: {"type":"image_edit.completed","b64_json":"AQI="}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
      {
        readStream: async (outcome, host) => {
          if (outcome.kind === 'stream') {
            for await (const item of host.read(outcome.stream)) events.push(item);
          }
        },
      },
    );
    await Promise.all(streaming.detached);
    expect(streaming.answer.outcome.kind).toBe('stream');
    expect(events).toEqual([{ ok: true, value: { eventName: 'image_edit.completed', data: { type: 'image_edit.completed', b64_json: 'AQI=' } } }]);

    // Streaming edits request with 200 application/json -> fails as 502 stream required!
    const mismatch = await runPipeline(
      harness.pipelines.openaiImagesEdits,
      {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: uploadPayload({ prompt: 'Edit', stream: true }),
      },
      async () => Response.json({ created: 1, data: [] }),
    );
    await Promise.all(mismatch.detached);
    expect(mismatch.answer.http?.status).toBe(502);
    expect(mismatch.answer.outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { message: expect.stringContaining('stream is required') } },
    });
  });
});
