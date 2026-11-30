import { describe, expect, test, vi } from 'vitest';

import { chatgptFactsFor } from '../../../src/pipelines/common/facts.ts';
import { createAuthorizeAndRetryStage } from '../../../src/pipelines/common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../../src/pipelines/common/stages/authorize.ts';
import { stripHeaders } from '../../../src/pipelines/common/stages/strip-headers.ts';
import { openAIImagesGenerationsDial } from '../../../src/pipelines/image/openai-images-generations/stages/dial.ts';
import {
  CALLER_HEADERS,
  createChatGPTHarness,
  DEFAULT_UPSTREAM,
  IMAGE_MODEL,
  runPipeline,
} from '../helpers.ts';
import type { Fetcher, HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, type Result } from '@floway-dev/pipeline';
import type { OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, RESPONSE_CANARY_KEY } from '@floway-dev/test-utils';
import {
  httpTerminal,
  type ProtocolStreamError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

describe('ChatGPT openaiImagesGenerations pipeline', () => {
  test('decides stream vs result strictly from requested stream flag, never sniffing content-type', async () => {
    const harness = createChatGPTHarness();

    // Non-streaming request with upstream 200 text/event-stream -> MUST NOT sniff into stream!
    const nonStreamWithSse = await runPipeline(
      harness.pipelines.openaiImagesGenerations,
      {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: { model: 'published', prompt: 'Draw a circle', stream: false },
      },
      async () => new Response('event: image_generation.partial_image\ndata: {"type":"image_generation.partial_image"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    await Promise.all(nonStreamWithSse.detached);
    expect(nonStreamWithSse.answer.http?.status).toBe(502);
    expect(nonStreamWithSse.answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });

    // Streaming request with upstream 200 text/event-stream -> parses stream!
    const events: Result<OpenAIImagesStreamItem, ProtocolStreamError>[] = [];
    const streamWithSse = await runPipeline(
      harness.pipelines.openaiImagesGenerations,
      {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: { model: 'published', prompt: 'Draw a circle', stream: true },
      },
      async () => new Response('event: image_generation.completed\ndata: {"type":"image_generation.completed","b64_json":"AQI="}\n\n', {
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
    await Promise.all(streamWithSse.detached);
    expect(streamWithSse.answer.outcome.kind).toBe('stream');
    expect(events).toEqual([{ ok: true, value: { eventName: 'image_generation.completed', data: { type: 'image_generation.completed', b64_json: 'AQI=' } } }]);

    // Streaming request with upstream 200 application/json -> fails as 502 stream required!
    const streamWithJson = await runPipeline(
      harness.pipelines.openaiImagesGenerations,
      {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: { model: 'published', prompt: 'Draw a circle', stream: true },
      },
      async () => Response.json({ created: 1, data: [] }),
    );
    await Promise.all(streamWithJson.detached);
    expect(streamWithJson.answer.http?.status).toBe(502);
    expect(streamWithJson.answer.outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { message: expect.stringContaining('stream is required') } },
    });
  });

  test('enforces Free plan gate on cached token, OAuth refresh, and 401 sibling winner', async () => {
    // 1. Cached Free plan
    const cachedHarness = createChatGPTHarness();
    cachedHarness.state.accounts[0]!.accessToken!.planType = 'free';
    const cachedTransport = vi.fn<Fetcher>();
    const cachedResult = await runPipeline(
      cachedHarness.pipelines.openaiImagesGenerations,
      { 'http.headers': CALLER_HEADERS, upstream: DEFAULT_UPSTREAM, model: IMAGE_MODEL, payload: { model: 'published', prompt: 'Generate' } },
      cachedTransport,
    );
    expect(cachedResult.answer).toMatchObject({ http: { status: 403 }, outcome: { kind: 'error', source: 'local' } });
    expect(cachedTransport).not.toHaveBeenCalled();

    // 2. OAuth refresh observes Free plan
    const refreshedHarness = createChatGPTHarness({ accessToken: null });
    const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'free' } })).toString('base64url');
    const refreshTransport = vi.fn<Fetcher>(async url => {
      expect(url).toContain('/oauth/token');
      return Response.json({ access_token: 'refreshed', refresh_token: 'rotated', id_token: `e30.${claims}.signature`, expires_in: 3600 });
    });
    const refreshedResult = await runPipeline(
      refreshedHarness.pipelines.openaiImagesGenerations,
      { 'http.headers': CALLER_HEADERS, upstream: DEFAULT_UPSTREAM, model: IMAGE_MODEL, payload: { model: 'published', prompt: 'Generate' } },
      refreshTransport,
    );
    expect(refreshedResult.answer).toMatchObject({ http: { status: 403 }, outcome: { kind: 'error', source: 'local' } });
    expect(refreshTransport).toHaveBeenCalledOnce();
    expect(refreshedHarness.state.accounts[0]).toMatchObject({ accessToken: { token: 'refreshed', planType: 'free' }, refresh_token: 'rotated' });

    // 3. 401 sibling token winner carries Free plan
    const siblingHarness = createChatGPTHarness();
    const winner = { ...siblingHarness.state.accounts[0]!.accessToken!, token: 'winner', planType: 'free' };
    const siblingTransport = vi.fn<Fetcher>(async (_url, init) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer access');
      siblingHarness.state.accounts[0]!.accessToken = winner;
      siblingHarness.state.accounts[0]!.refresh_token = 'sibling-rotation';
      return Response.json({ error: { code: 'expired_token', message: 'Expired' } }, { status: 401 });
    });
    const siblingResult = await runPipeline(
      siblingHarness.pipelines.openaiImagesGenerations,
      { 'http.headers': CALLER_HEADERS, upstream: DEFAULT_UPSTREAM, model: IMAGE_MODEL, payload: { model: 'published', prompt: 'Generate' } },
      siblingTransport,
    );
    expect(siblingResult.answer).toMatchObject({ http: { status: 403 }, outcome: { kind: 'error', source: 'local' } });
    expect(siblingTransport).toHaveBeenCalledOnce();
    expect(siblingHarness.state.accounts[0]).toMatchObject({ accessToken: winner, refresh_token: 'sibling-rotation' });
  });

  test('leaves recorded quota unchanged on headerless 200 and preserves response canary', async () => {
    const harness = createChatGPTHarness();
    const quotaSnapshot = { codex: { fetchedAt: 1, data: { observed_at: '2026-01-01T00:00:00Z', active_limit: 'codex', primary_used_percent: 42 } } };
    harness.state.accounts[0]!.quotaSnapshot = quotaSnapshot;

    const canary = createResponseCanary(chatgptFactsFor<'openaiImagesGenerations'>());
    const wrapped = canary.space.compose('test.imagesGen.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiImagesGenerations'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
        [RESPONSE_CANARY_KEY]: optional<symbol>(),
      },
      stages: [
        stripHeaders,
        createAuthorizeStage<'openaiImagesGenerations'>(harness.service, { images: true }),
        openAIImagesGenerationsDial,
        createAuthorizeAndRetryStage(harness.service, { images: true }),
        canary.inject,
      ],
      ending: httpTerminal,
    });

    const detached: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { detached.push(work); } });
    try {
      const call = host.run(asEntry(wrapped), {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: IMAGE_MODEL,
        payload: { model: 'published', prompt: 'Generate' },
      }, { services: createTestUpstreamServices(async () => Response.json({ created: 1, data: [] })) });
      const answer = await call;
      assertResponseCanary(answer, canary.token);
      expect(answer.outcome).toEqual({ kind: 'result', result: { created: 1, data: [] } });
      host.discard(call);
    } finally {
      host.close();
    }
    expect(detached).toHaveLength(0);
    expect(harness.state.accounts[0]!.quotaSnapshot).toEqual(quotaSnapshot);
  });
});
