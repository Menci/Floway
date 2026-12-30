import { describe, expect, test } from 'vitest';

import { assertCustomUpstreamRecord, parseCustomUpstreamConfig } from '../src/config.ts';
import {
  customFetchModels,
  derivedPathFor,
  geminiGenerateContentPath,
  geminiModelIdOf,
} from '../src/fetch.ts';
import { customUpstreamRegistration } from '../src/registration.ts';
import { directFetcher, type Fetcher } from '@floway-dev/http';
import type { HostScope } from '@floway-dev/pipeline';
import { jsonResponse, runPipeline, sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type ProtocolOp,
  type OperationResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices, type UpstreamPipelineRequest } from '@floway-dev/upstream/testing';

const baseRecord: UpstreamRecord & { readonly version: number } = {
  id: 'up_test',
  kind: 'custom',
  version: 1,
  name: 'Test Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-04-29T00:00:00.000Z',
  updatedAt: '2026-04-29T00:00:00.000Z',
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
  },
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

const runCustomPipeline = async <Op extends ProtocolOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: OperationResponse<Op>, host: HostScope) => void | Promise<void>,
): Promise<OperationResponse<Op>> => {
  const result = await runPipeline(
    customUpstreamRegistration.pipelines[op]!,
    req,
    stubUpstreamServices({ http: { fetcher: () => fetcher } }),
    onResponse === undefined ? {} : { onResponse },
  );
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  return result.response;
};

describe('custom transport URLs and auth styles', () => {
  test('geminiModelIdOf strips a single leading models/ prefix and throws when empty', () => {
    expect(geminiModelIdOf('gemini-3-flash')).toBe('gemini-3-flash');
    expect(geminiModelIdOf('models/gemini-3-flash')).toBe('gemini-3-flash');
    expect(geminiModelIdOf('models/models/gemini-3-flash')).toBe('models/gemini-3-flash');
    expect(() => geminiModelIdOf('')).toThrow('Invalid Gemini upstream model id');
    expect(() => geminiModelIdOf('models/')).toThrow('Invalid Gemini upstream model id');
    expect(() => geminiModelIdOf('models/   ')).toThrow('Invalid Gemini upstream model id');
  });

  test('geminiGenerateContentPath and derivedPathFor strip trailing slashes from pathOverrides before appending segments', () => {
    const configWithTrailingSlashes = parseCustomUpstreamConfig({
      ...baseRecord.config as Record<string, unknown>,
      pathOverrides: {
        '/v1beta/models': '/v1beta/models/',
        '/responses': '/api/v1/responses/',
        '/messages': '/api/v1/messages/',
      },
    });
    expect(geminiGenerateContentPath(configWithTrailingSlashes, 'gemini-3-flash', 'streamGenerateContent'))
      .toBe('/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse');
    expect(geminiGenerateContentPath(configWithTrailingSlashes, 'gemini-3-flash', 'countTokens'))
      .toBe('/v1beta/models/gemini-3-flash:countTokens');
    expect(derivedPathFor(configWithTrailingSlashes, '/responses', '/compact'))
      .toBe('/api/v1/responses/compact');
    expect(derivedPathFor(configWithTrailingSlashes, '/messages', '/count_tokens'))
      .toBe('/api/v1/messages/count_tokens');

    const rootOverrideConfig = parseCustomUpstreamConfig({
      ...baseRecord.config as Record<string, unknown>,
      pathOverrides: { '/v1beta/models': '/' },
    });
    expect(geminiGenerateContentPath(rootOverrideConfig, 'gemini-3-flash', 'streamGenerateContent'))
      .toBe('/gemini-3-flash:streamGenerateContent?alt=sse');
  });

  test('admin pathOverrides replace defaults and propagate cleanly to derived sub-paths', async () => {
    const record: UpstreamRecord & { readonly version: number } = {
      ...baseRecord,
      config: {
        ...(baseRecord.config as Record<string, unknown>),
        pathOverrides: {
          '/messages': '/api/v1/messages/',
          '/responses': '/api/v1/responses/',
          '/alpha/search': '/api/search',
        },
      },
    };
    const snapshot = toUpstreamSnapshot(record);
    const model = stubUpstreamModel({ upstreamModelId: 'm-1' });
    const seen: string[] = [];

    const fetcher: Fetcher = async url => {
      seen.push(url);
      if (url.endsWith('/messages/')) return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      if (url.endsWith('/chat/completions')) return sseResponse('data: [DONE]\n\n');
      if (url.endsWith('/responses/compact')) return jsonResponse({ id: 'cmp_1', object: 'response.compaction', output: [] });
      return jsonResponse({});
    };

    await runCustomPipeline(
      'anthropicMessages',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model,
        payload: { max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessagesCountTokens',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model,
        payload: { max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      fetcher,
    );
    await runCustomPipeline(
      'openaiResponses',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model,
        payload: { input: [] },
        action: 'compact',
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    );
    await runCustomPipeline(
      'openaiResponsesInputTokens',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model,
        payload: { input: [] },
      },
      fetcher,
    );
    await runCustomPipeline(
      'alphaSearch',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model,
        payload: { query: 'hi' },
      },
      fetcher,
    );
    await runCustomPipeline(
      'openaiChatCompletions',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model,
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    );

    expect(seen).toEqual([
      'https://custom.example.com/api/v1/messages/',
      'https://custom.example.com/api/v1/messages/count_tokens',
      'https://custom.example.com/api/v1/responses/compact',
      'https://custom.example.com/api/v1/responses/input_tokens',
      'https://custom.example.com/api/search',
      'https://custom.example.com/v1/chat/completions',
    ]);
  });

  test('customFetchModels uses modelsFetch.authStyle independently from the inference protocol', async () => {
    const { config: stored } = assertCustomUpstreamRecord(baseRecord);
    const record: UpstreamRecord & { readonly version: number } = {
      ...baseRecord,
      config: {
        ...stored,
        endpoints: { anthropicMessages: {} },
        modelsFetch: { enabled: true, authStyle: 'bearer' },
      },
    };
    const { config } = assertCustomUpstreamRecord(record);
    const observed: { hostname: string; authorization: string | null; xApiKey: string | null }[] = [];

    await withMockedFetch(
      request => {
        observed.push({
          hostname: new URL(request.url).hostname,
          authorization: request.headers.get('authorization'),
          xApiKey: request.headers.get('x-api-key'),
        });
        return new Response('{}', { status: 200 });
      },
      async () => {
        await customFetchModels(config, { method: 'GET' }, directFetcher);
      },
    );

    await runCustomPipeline(
      'anthropicMessages',
      {
        'inbound.http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: stubUpstreamModel({ upstreamModelId: 'claude' }),
        payload: { max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      async (url, init) => {
        const headers = new Headers(init.headers);
        observed.push({
          hostname: new URL(url).hostname,
          authorization: headers.get('authorization'),
          xApiKey: headers.get('x-api-key'),
        });
        return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      },
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    );

    expect(observed).toEqual([
      { hostname: 'custom.example.com', authorization: 'Bearer sk-test', xApiKey: null },
      { hostname: 'custom.example.com', authorization: null, xApiKey: 'sk-test' },
    ]);
  });

  test('an empty apiKey sends neither Authorization, x-api-key, nor anthropic-version', async () => {
    const record: UpstreamRecord & { readonly version: number } = {
      ...baseRecord,
      config: {
        baseUrl: 'https://internal.example.com',
        apiKey: '',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [],
      },
    };
    const snapshot = toUpstreamSnapshot(record);
    const model = stubUpstreamModel({ upstreamModelId: 'local' });
    const observed: Array<{ auth: string | null; xApiKey: string | null; anthropicVersion: string | null }> = [];

    const fetcher: Fetcher = async (url, init) => {
      const headers = new Headers(init.headers);
      observed.push({
        auth: headers.get('authorization'),
        xApiKey: headers.get('x-api-key'),
        anthropicVersion: headers.get('anthropic-version'),
      });
      if (url.endsWith('/messages')) return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      return sseResponse('data: [DONE]\n\n');
    };

    await runCustomPipeline(
      'openaiChatCompletions',
      { 'inbound.http.headers': [], upstream: snapshot, model, payload: { messages: [{ role: 'user', content: 'hi' }] } },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessages',
      {
        'inbound.http.headers': [],
        upstream: snapshot,
        model,
        payload: { max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    );

    expect(observed).toEqual([
      { auth: null, xApiKey: null, anthropicVersion: null },
      { auth: null, xApiKey: null, anthropicVersion: null },
    ]);
  });

  test('customFetchModels selects /v1beta/models for x-goog-api-key, /v1/models for other auth styles, and honors endpoint overrides', async () => {
    const observed: Array<{ pathname: string; authorization: string | null; xApiKey: string | null; xGoogApiKey: string | null }> = [];
    const runFetch = async (modelsFetch: { enabled: true; authStyle: 'bearer' | 'x-api-key' | 'x-goog-api-key'; endpoint?: string }) => {
      const config = parseCustomUpstreamConfig({
        ...(baseRecord.config as Record<string, unknown>),
        modelsFetch,
      });
      await customFetchModels(config, { method: 'GET' }, directFetcher);
    };

    await withMockedFetch(
      request => {
        observed.push({
          pathname: new URL(request.url).pathname,
          authorization: request.headers.get('authorization'),
          xApiKey: request.headers.get('x-api-key'),
          xGoogApiKey: request.headers.get('x-goog-api-key'),
        });
        return new Response('{}', { status: 200 });
      },
      async () => {
        await runFetch({ enabled: true, authStyle: 'bearer' });
        await runFetch({ enabled: true, authStyle: 'x-api-key' });
        await runFetch({ enabled: true, authStyle: 'x-goog-api-key' });
        await runFetch({ enabled: true, authStyle: 'x-goog-api-key', endpoint: '/v1/models' });
      },
    );

    expect(observed).toEqual([
      { pathname: '/v1/models', authorization: 'Bearer sk-test', xApiKey: null, xGoogApiKey: null },
      { pathname: '/v1/models', authorization: null, xApiKey: 'sk-test', xGoogApiKey: null },
      { pathname: '/v1beta/models', authorization: null, xApiKey: null, xGoogApiKey: 'sk-test' },
      { pathname: '/v1/models', authorization: null, xApiKey: null, xGoogApiKey: 'sk-test' },
    ]);
  });

  test('customFetchModels replaces an existing cursor parameter while preserving other endpoint query parameters', async () => {
    const config = parseCustomUpstreamConfig({
      ...(baseRecord.config as Record<string, unknown>),
      modelsFetch: { enabled: true, authStyle: 'x-api-key', endpoint: '/v1/models?limit=20&after_id=old' },
    });
    let observedUrl: string | null = null;

    await withMockedFetch(
      request => {
        observedUrl = request.url;
        return new Response('{}', { status: 200 });
      },
      async () => {
        await customFetchModels(config, { method: 'GET' }, directFetcher, { param: 'after_id', value: 'next/1' });
      },
    );

    expect(observedUrl).toBe('https://custom.example.com/v1/models?limit=20&after_id=next%2F1');
  });
});
