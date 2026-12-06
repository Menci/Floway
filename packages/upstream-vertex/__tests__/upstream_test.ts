import { beforeEach, expect, test } from 'vitest';

import { recordingFetcher, userCredentials, vertexRecord, vertexRuntimeRepo } from './fixtures.ts';
import { clearInProcessVertexTokenCache } from '../src/credentials.ts';
import { createVertexUpstream, projectVertexModels } from '../src/upstream.ts';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import { identityWrapUpstreamCall, type Fetcher, type UpstreamModel, type UpstreamModelConfig } from '@floway-dev/upstream';

const MODELS: UpstreamModelConfig[] = [
  { kind: 'chat', upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } },
  { kind: 'chat', upstreamModelId: 'claude-sonnet-4-5@20250929', publicModelId: 'claude-sonnet-4-5', endpoints: { anthropicMessages: {} } },
  { kind: 'chat', upstreamModelId: 'meta/llama-4-maverick-17b-128e-instruct-maas', endpoints: { openaiChatCompletions: {} } },
];

beforeEach(() => {
  clearInProcessVertexTokenCache();
});

const setup = (location = 'global', initialState: unknown = null) => {
  const record = vertexRecord({ projectId: 'my-project', location, credentials: userCredentials() }, undefined, initialState);
  const { repo, getState } = vertexRuntimeRepo(record);
  const upstream = createVertexUpstream(record);
  const models = projectVertexModels(record, MODELS);
  const model = (upstreamModelId: string): UpstreamModel => models.find(candidate => candidate.upstreamModelId === upstreamModelId)!;
  const opts = (fetcher: Fetcher, extra: Partial<{ anthropicBeta: string[]; headers: Headers }> = {}) => ({
    fetcher,
    repo,
    waitUntil: () => {},
    headers: extra.headers ?? new Headers(),
    wrapUpstreamCall: identityWrapUpstreamCall,
    anthropicBeta: extra.anthropicBeta ?? [],
  });
  return { upstream: upstream.instance, model, opts, repo, getState };
};

const GEMINI_BODY: GeminiGenerateContentPayload = {
  contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  systemInstruction: { parts: [{ text: 'be brief' }] },
  generationConfig: { maxOutputTokens: 64 },
  safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
};

test('Gemini streams from the Google publisher model with the minted bearer and quota project', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api, token } = recordingFetcher();

  const result = await upstream.callGeminiGenerateContent(model('gemini-2.5-pro'), GEMINI_BODY, undefined, opts(fetcher));

  expect(result.ok).toBe(false);
  expect(token).toHaveLength(1);
  expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
  expect(api[0]!.headers.get('authorization')).toBe('Bearer ya29.token-1');
  expect(api[0]!.headers.get('x-goog-user-project')).toBe('quota-project');
  expect(JSON.parse(api[0]!.body)).toEqual(GEMINI_BODY);
});

test('regional and multi-region locations select their own hosts', async () => {
  for (const [location, host] of [['us-east5', 'us-east5-aiplatform.googleapis.com'], ['eu', 'aiplatform.eu.rep.googleapis.com']] as const) {
    const { upstream, model, opts } = setup(location);
    const { fetcher, api } = recordingFetcher();
    await upstream.callGeminiGenerateContent(model('gemini-2.5-pro'), GEMINI_BODY, undefined, opts(fetcher));
    expect(api[0]!.url).toBe(`https://${host}/v1/projects/my-project/locations/${location}/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse`);
  }
});

test('Gemini countTokens sends only the fields Vertex counts', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api } = recordingFetcher(() => Response.json({ totalTokens: 7 }));

  const result = await upstream.callGeminiGenerateContentCountTokens(model('gemini-2.5-pro'), GEMINI_BODY, undefined, opts(fetcher));

  expect(result.http.status).toBe(200);
  expect(result.modelKey).toBe('gemini-2.5-pro');
  expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-2.5-pro:countTokens');
  expect(JSON.parse(api[0]!.body)).toEqual({
    contents: GEMINI_BODY.contents,
    systemInstruction: GEMINI_BODY.systemInstruction,
    generationConfig: GEMINI_BODY.generationConfig,
  });
});

test('Claude takes the Messages body on streamRawPredict with the model in the path', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api } = recordingFetcher();

  await upstream.callAnthropicMessages(
    model('claude-sonnet-4-5@20250929'),
    { max_tokens: 32, messages: [{ role: 'user', content: 'hi' }], anthropic_version: '2023-06-01', model: 'leaked' } as never,
    undefined,
    opts(fetcher, { anthropicBeta: ['context-1m-2025-08-07'] }),
  );

  expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-sonnet-4-5@20250929:streamRawPredict');
  expect(api[0]!.headers.get('anthropic-beta')).toBe('context-1m-2025-08-07');
  expect(JSON.parse(api[0]!.body)).toEqual({
    anthropic_version: 'vertex-2023-10-16',
    max_tokens: 32,
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
});

test('Claude token counting addresses the fixed count-tokens model and names the model in the body', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api } = recordingFetcher(() => Response.json({ input_tokens: 3 }));

  const result = await upstream.callAnthropicMessagesCountTokens(
    model('claude-sonnet-4-5@20250929'),
    { max_tokens: 1, messages: [{ role: 'user', content: 'hi' }], anthropic_version: '2023-06-01' } as never,
    undefined,
    opts(fetcher),
  );

  expect(result.http.status).toBe(200);
  expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/count-tokens:rawPredict');
  expect(JSON.parse(api[0]!.body)).toEqual({
    anthropic_version: 'vertex-2023-10-16',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'hi' }],
    model: 'claude-sonnet-4-5@20250929',
  });
});

test('a model published by another vendor has no Anthropic Messages surface', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api } = recordingFetcher();
  await expect(upstream.callAnthropicMessages(model('meta/llama-4-maverick-17b-128e-instruct-maas'), { max_tokens: 1, messages: [] }, undefined, opts(fetcher)))
    .rejects.toThrow('is published by meta, not anthropic');
  expect(api).toHaveLength(0);
});

test('the OpenAI-compatible endpoint names a bare Gemini id by its publisher and keeps an explicit one', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api } = recordingFetcher();

  await upstream.callOpenAIChatCompletions(model('gemini-2.5-pro'), { messages: [{ role: 'user', content: 'hi' }] }, undefined, opts(fetcher));
  await upstream.callOpenAIChatCompletions(model('meta/llama-4-maverick-17b-128e-instruct-maas'), { messages: [{ role: 'user', content: 'hi' }] }, undefined, opts(fetcher));

  expect(api.map(request => request.url)).toEqual([
    'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions',
    'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions',
  ]);
  expect(api.map(request => (JSON.parse(request.body) as { model: string; stream: boolean }))).toEqual([
    { messages: [{ role: 'user', content: 'hi' }], stream: true, model: 'google/gemini-2.5-pro' },
    { messages: [{ role: 'user', content: 'hi' }], stream: true, model: 'meta/llama-4-maverick-17b-128e-instruct-maas' },
  ]);
});

test('a caller cannot replace the credential headers', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api } = recordingFetcher();
  const headers = new Headers({ authorization: 'Bearer client', 'x-goog-user-project': 'someone-else' });
  await upstream.callGeminiGenerateContent(model('gemini-2.5-pro'), GEMINI_BODY, undefined, opts(fetcher, { headers }));
  expect(api[0]!.headers.get('authorization')).toBe('Bearer ya29.token-1');
  expect(api[0]!.headers.get('x-goog-user-project')).toBe('quota-project');
});

test('a 401 on a cached token invalidates and transparently retries once with a newly minted token', async () => {
  const staleState = { accessToken: { token: 'ya29.stale-persisted', expiresAt: Date.now() + 3_600_000 } };
  const { upstream, model, opts } = setup('global', staleState);
  const { fetcher, api, token } = recordingFetcher(request => (
    request.headers.get('authorization') === 'Bearer ya29.stale-persisted'
      ? new Response('{"error":{"code":401}}', { status: 401 })
      : Response.json({ totalTokens: 7 })
  ));

  const result = await upstream.callGeminiGenerateContentCountTokens(model('gemini-2.5-pro'), GEMINI_BODY, undefined, opts(fetcher));

  expect(result.http.status).toBe(200);
  expect(token).toHaveLength(1);
  expect(api.map(request => request.headers.get('authorization'))).toEqual([
    'Bearer ya29.stale-persisted',
    'Bearer ya29.token-1',
  ]);
});

test('a 401 on a freshly minted token drops the cached token and returns 401 verbatim without retrying', async () => {
  const { upstream, model, opts } = setup();
  const { fetcher, api, token } = recordingFetcher(() => new Response('{"error":{"code":401}}', { status: 401 }));

  const rejected = await upstream.callGeminiGenerateContent(model('gemini-2.5-pro'), GEMINI_BODY, undefined, opts(fetcher));
  expect(rejected.ok).toBe(false);
  if (!rejected.ok) expect(rejected.http.status).toBe(401);
  expect(token).toHaveLength(1);
  expect(api).toHaveLength(1);

  // Subsequent request mints anew instead of reusing the rejected token.
  await upstream.callGeminiGenerateContent(model('gemini-2.5-pro'), GEMINI_BODY, undefined, opts(fetcher));
  expect(token).toHaveLength(2);
  expect(api.map(request => request.headers.get('authorization'))).toEqual(['Bearer ya29.token-1', 'Bearer ya29.token-2']);
});

test('a user credential without quota_project_id bills to the configured project', async () => {
  const record = vertexRecord({
    projectId: 'configured-project',
    location: 'global',
    credentials: userCredentials({ quota_project_id: undefined }),
  });
  const { repo } = vertexRuntimeRepo(record);
  const upstream = createVertexUpstream(record).instance;
  const gemini = projectVertexModels(record, MODELS)[0]!;
  const { fetcher, api } = recordingFetcher();

  await upstream.callGeminiGenerateContent(gemini, GEMINI_BODY, undefined, {
    fetcher,
    repo,
    waitUntil: () => {},
    headers: new Headers(),
    wrapUpstreamCall: identityWrapUpstreamCall,
  });

  expect(api[0]!.headers.get('x-goog-user-project')).toBe('configured-project');
});

test('the catalog is exactly the manual models', async () => {
  const { upstream, repo } = setup();
  const models = await upstream.getModels({ fetcher: () => Promise.reject(new Error('no network')), repo, manualModels: MODELS });
  expect(models.map(model => [model.id, model.upstreamModelId, Object.keys(model.endpoints)])).toEqual([
    ['gemini-2.5-pro', 'gemini-2.5-pro', ['geminiGenerateContent', 'openaiChatCompletions']],
    ['claude-sonnet-4-5', 'claude-sonnet-4-5@20250929', ['anthropicMessages']],
    ['meta/llama-4-maverick-17b-128e-instruct-maas', 'meta/llama-4-maverick-17b-128e-instruct-maas', ['openaiChatCompletions']],
  ]);
  expect(models.every(model => model.kind === 'chat' && model.enabledFlags.has('strip-billing-attribution'))).toBe(true);
});
