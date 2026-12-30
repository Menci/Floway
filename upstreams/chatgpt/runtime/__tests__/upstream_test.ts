import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { CHATGPT_DEFAULT_OPTIONS } from '../src/defaults.ts';
import { chatgptUpstreamRegistration } from '../src/registration.ts';
import type { ChatGPTAccessTokenEntry, ChatGPTUpstreamState } from '../src/state.ts';
import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from './upstream-state-repo.ts';
import { directFetcher } from '@floway-dev/http';
import { isStream } from '@floway-dev/pipeline';
import { readJsonRequest, runPipeline } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamResponsesSession, stubUpstreamServices } from '@floway-dev/upstream/testing';

const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

const freshAccessToken: ChatGPTAccessTokenEntry = { token: 'at', expiresAt: farFutureMs, refreshedAt: 'now' };

const baseRecord: UpstreamRecord & { version: number } = {
  id: 'up_chatgpt',
  kind: 'chatgpt',
  name: 'ChatGPT Plus',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-05T00:00:00.000Z',
  updatedAt: '2026-06-05T00:00:00.000Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }] },
  state: { accounts: [{ chatgptAccountId: 'acc', refresh_token: 'rt_v1', state: 'active', state_updated_at: '2026-01-01T00:00:00Z', openaiDeviceId: '11111111-2222-4333-8444-555555555555', accessToken: null, quotaSnapshot: null }] },
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
};

const recordWithAccessToken = (entry: ChatGPTAccessTokenEntry = freshAccessToken): UpstreamRecord & { version: number } => ({
  ...baseRecord,
  state: { accounts: [{ chatgptAccountId: 'acc', refresh_token: 'rt_v1', state: 'active', state_updated_at: '2026-01-01T00:00:00Z', openaiDeviceId: '11111111-2222-4333-8444-555555555555', accessToken: entry, quotaSnapshot: null }] },
});

let current: (UpstreamRecord & { version: number }) | null;
let repo: UpstreamStateRepoStub;
let runtimeRepo: UpstreamRuntimeRepo;

beforeEach(() => {
  current = recordWithAccessToken();
  repo = createUpstreamStateRepoStub(() => current, state => {
    current = { ...current!, state: state as ChatGPTUpstreamState };
  });
  runtimeRepo = { recordUpstreamMetric: async () => {}, upstreams: repo };
});

afterEach(() => vi.restoreAllMocks());

const sseResponse = (): Response => new Response(
  new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r","object":"response","model":"gpt-5.4","status":"in_progress","output":[],"incomplete_details":null,"error":null}}\n\n'));
      c.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r","object":"response","model":"gpt-5.4","status":"completed","output":[],"incomplete_details":null,"error":null}}\n\n'));
      c.close();
    },
  }),
  { status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }) },
);

const modelsResponse = (): Response => new Response(JSON.stringify({
  models: [
    { slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', context_window: 272000, max_context_window: 1000000, use_responses_lite: false },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', context_window: 272000, max_context_window: 1000000, use_responses_lite: true },
  ],
}), { status: 200, headers: new Headers({ 'content-type': 'application/json' }) });

const idToken = (planType = 'plus'): string => [
  Buffer.from('{}').toString('base64url'),
  Buffer.from(JSON.stringify({
    email: 'a@b.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acc',
      chatgpt_user_id: 'usr',
      chatgpt_plan_type: planType,
    },
  })).toString('base64url'),
  Buffer.from('signature').toString('base64url'),
].join('.');

const oauthTokenResponse = (overrides: Partial<{ access_token: string; refresh_token: string; expires_in: number }> = {}): Response => new Response(JSON.stringify({
  access_token: overrides.access_token ?? 'at_minted',
  refresh_token: overrides.refresh_token ?? 'rt_v2',
  id_token: idToken(),
  expires_in: overrides.expires_in ?? 3600,
}), { status: 200, headers: new Headers({ 'content-type': 'application/json' }) });

describe('chatgptUpstreamRegistration', () => {
  test('default options declare openaiResponsesStore: force-false and openaiResponsesImageGeneration: shim', () => {
    expect(CHATGPT_DEFAULT_OPTIONS.openaiResponsesStore).toBe('force-false');
    expect(chatgptUpstreamRegistration.defaultOptions.openaiResponsesStore).toBe('force-false');
    expect(CHATGPT_DEFAULT_OPTIONS.openaiResponsesImageGeneration).toBe('shim');
    expect(chatgptUpstreamRegistration.defaultOptions.openaiResponsesImageGeneration).toBe('shim');
  });

  test('getModels uses the cached access token when fresh and surfaces every catalog entry', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(modelsResponse());
    const models = await chatgptUpstreamRegistration.getModels(baseRecord, { fetcher: directFetcher, repo: runtimeRepo });
    expect(models.map(m => m.id)).toEqual(['gpt-5.4', 'codex-auto-review', 'gpt-image-2']);
    expect(models[0].endpoints).toEqual({ openaiResponses: {} });
    expect(models[0].limits).toEqual({ max_context_window_tokens: 1000000 });
    expect(models[0].upstreamData).toEqual({ useResponsesLite: false });
    expect(models[1].upstreamData).toEqual({ useResponsesLite: true });
    expect(models[2]).toMatchObject({
      kind: 'generation',
      generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
    });
    expect(models[0].options.openaiResponsesStore).toBe('force-false');
    expect(models[0].options.openaiResponsesWebSearch).toBe('native');
    expect(models[1].options.openaiResponsesWebSearch).toBe('shim');
    expect(models[0].options.openaiResponsesImageGeneration).toBe('shim');
    expect(models[1].options.openaiResponsesImageGeneration).toBe('shim');
  });

  test.each(['native', 'shim'] as const)('respects an explicit %s web search and image generation mode on both Responses variants', async mode => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(modelsResponse());
    const models = await chatgptUpstreamRegistration.getModels(
      { ...baseRecord, optionOverrides: { openaiResponsesWebSearch: mode, openaiResponsesImageGeneration: mode } },
      { fetcher: directFetcher, repo: runtimeRepo },
    );
    expect(models[0].options.openaiResponsesWebSearch).toBe(mode);
    expect(models[1].options.openaiResponsesWebSearch).toBe(mode);
    expect(models[0].options.openaiResponsesImageGeneration).toBe(mode);
    expect(models[1].options.openaiResponsesImageGeneration).toBe(mode);
  });

  test('getModels mints an access token when none is cached, then fetches the catalog', async () => {
    current = baseRecord;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : (input as Request).url);
      if (url.includes('/oauth/token')) return oauthTokenResponse();
      if (url.includes('/codex/models')) return modelsResponse();
      throw new Error(`unexpected fetch ${url}`);
    });
    const models = await chatgptUpstreamRegistration.getModels(baseRecord, { fetcher: directFetcher, repo: runtimeRepo });
    expect(models.map(m => m.id)).toEqual(['gpt-5.4', 'codex-auto-review', 'gpt-image-2']);
    const urls = fetchSpy.mock.calls.map(c => typeof c[0] === 'string' ? c[0] : (c[0] as URL | Request).toString());
    expect(urls.some(u => u.includes('/oauth/token'))).toBe(true);
    expect(urls.some(u => u.includes('/codex/models'))).toBe(true);
    const account = (current!.state as ChatGPTUpstreamState).accounts[0];
    expect(account.refresh_token).toBe('rt_v2');
    expect(account.accessToken?.token).toBe('at_minted');
  });

  test('getModels uses the refreshed access-token plan over import-time config', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => modelsResponse());
    current = recordWithAccessToken({ ...freshAccessToken, planType: 'free' });
    const downgraded = await chatgptUpstreamRegistration.getModels(baseRecord, { fetcher: directFetcher, repo: runtimeRepo });
    expect(downgraded.map(model => model.id)).not.toContain('gpt-image-2');

    const importedFree: UpstreamRecord = {
      ...baseRecord,
      config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'free' }] },
    };
    current = recordWithAccessToken({ ...freshAccessToken, planType: 'plus' });
    const upgraded = await chatgptUpstreamRegistration.getModels(importedFree, { fetcher: directFetcher, repo: runtimeRepo });
    expect(upgraded.map(model => model.id)).toContain('gpt-image-2');
  });

  test('openaiResponses pipeline preserves developer messages on the Codex wire', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());

    const { response } = await runPipeline(
      chatgptUpstreamRegistration.pipelines.openaiResponses!,
      {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(baseRecord),
        model: stubUpstreamModel({ id: 'gpt-5.4', upstreamModelId: 'gpt-5.4', display_name: 'gpt-5.4', endpoints: { openaiResponses: {} } }),
        payload: {
          input: [
            { type: 'message', role: 'developer', content: 'base instructions' },
            { type: 'message', role: 'user', content: 'hi' },
            { type: 'message', role: 'developer', content: 'inline instructions' },
          ],
          stream: true,
        },
        action: 'generate',
      },
      stubUpstreamServices({ repo: runtimeRepo, responsesSession: stubUpstreamResponsesSession() }),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.body)) {
              // Drain stream to completion.
            }
          }
        },
      },
    );
    expect(response.response.ok).toBe(true);

    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
    if (init === undefined) throw new Error('expected a ChatGPT upstream request');
    const body = await readJsonRequest(init) as Record<string, unknown>;
    expect(body.instructions).toBe("You're a helpful assistant.");
    expect(body.input).toEqual([
      { type: 'message', role: 'developer', content: 'base instructions' },
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'message', role: 'developer', content: 'inline instructions' },
    ]);
  });

  test('openaiImagesEdits pipeline sends byte-valued uploads as JSON data URLs to Codex', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      created: 1,
      data: [{ b64_json: 'ZWRpdA==' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const { response } = await runPipeline(
      chatgptUpstreamRegistration.pipelines.openaiImagesEdits!,
      {
        'inbound.http.headers': [['originator', 'chatgpt_cca']],
        upstream: toUpstreamSnapshot(baseRecord),
        model: stubUpstreamModel({
          id: 'gpt-image-2',
          upstreamModelId: 'gpt-image-2',
          display_name: 'GPT-Image-2',
          kind: 'generation',
          endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
        }),
        payload: {
          images: [{
            type: 'upload',
            file: {
              name: 'image.png',
              mediaType: 'image/png',
              bytes: new TextEncoder().encode('image'),
            },
          }],
          parameters: { prompt: 'make it blue' },
        },
      },
      stubUpstreamServices({ repo: runtimeRepo, responsesSession: stubUpstreamResponsesSession() }),
    );

    expect(response.response.ok).toBe(true);
    if (response.response.ok) {
      expect(response.response.value.head.status).toBe(200);
      expect(isStream(response.response.value.body)).toBe(false);
    }
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/images/edits');
    expect(new Headers((init as RequestInit).headers).get('originator')).toBe('chatgpt_cca');
    expect(await readJsonRequest(init as RequestInit)).toEqual({
      prompt: 'make it blue',
      images: [{ image_url: 'data:image/png;base64,aW1hZ2U=' }],
      model: 'gpt-image-2',
    });
  });
});
