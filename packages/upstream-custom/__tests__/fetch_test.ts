import { describe, expect, test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { customFetchModels } from '../src/fetch.ts';
import { customUpstreamPlugin } from '../src/index.ts';
import { directFetcher, type Fetcher } from '@floway-dev/http';
import { compile, createHostScope, type HostScope } from '@floway-dev/pipeline';
import { jsonResponse, sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamOp,
  type UpstreamPipelineRequest,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';

const baseRecord: UpstreamRecord = {
  id: 'up_test',
  kind: 'custom',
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
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

const runCustomPipeline = async <Op extends UpstreamOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
  onResponse?: (res: UpstreamPipelineResponse<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineResponse<Op>> => {
  const compiled = compile(customUpstreamPlugin.pipelines[op]!);
  const bgTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });
  let call: Promise<UpstreamPipelineResponse<Op>> | null = null;
  let res!: UpstreamPipelineResponse<Op>;
  let completed = false;
  try {
    call = host.run(compiled, req, stubUpstreamServices({ inferenceFetcher: () => fetcher }));
    res = await call;
    if (onResponse !== undefined) await onResponse(res, host);
    completed = true;
  } finally {
    if (call !== null) host.cancel(call);
    if (completed) host.close();
    else {
      try {
        host.close();
      } catch {
        // Preserve original failure.
      }
    }
  }
  await Promise.allSettled(bgTasks);
  return res;
};

describe('custom transport URLs and auth styles', () => {
  test('admin pathOverrides replace defaults and propagate to derived sub-paths', async () => {
    const record: UpstreamRecord = {
      ...baseRecord,
      config: {
        ...(baseRecord.config as Record<string, unknown>),
        pathOverrides: {
          '/messages': '/api/v1/messages',
          '/responses': '/api/v1/responses',
          '/alpha/search': '/api/search',
        },
      },
    };
    const snapshot = toUpstreamSnapshot(record);
    const model = stubUpstreamModel({ upstreamModelId: 'm-1' });
    const seen: string[] = [];

    const fetcher: Fetcher = async url => {
      seen.push(url);
      if (url.endsWith('/messages')) return sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      if (url.endsWith('/chat/completions')) return sseResponse('data: [DONE]\n\n');
      return jsonResponse({});
    };

    await runCustomPipeline(
      'anthropicMessages',
      {
        'inbound.headers': [],
        upstream: snapshot,
        model,
        payload: { body: { model: 'm-1', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value)) { /* drain */ }
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessagesCountTokens',
      {
        'inbound.headers': [],
        upstream: snapshot,
        model,
        payload: { body: { model: 'm-1', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
      },
      fetcher,
    );
    await runCustomPipeline(
      'openaiResponsesCompact',
      {
        'inbound.headers': [],
        upstream: snapshot,
        model,
        payload: { model: 'm-1', input: [] },
      },
      fetcher,
    );
    await runCustomPipeline(
      'alphaSearch',
      {
        'inbound.headers': [],
        upstream: snapshot,
        model,
        payload: { query: 'hi' },
      },
      fetcher,
    );
    await runCustomPipeline(
      'openaiChatCompletions',
      {
        'inbound.headers': [],
        upstream: snapshot,
        model,
        payload: { model: 'm-1', messages: [{ role: 'user', content: 'hi' }] },
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value)) { /* drain */ }
        }
      },
    );

    expect(seen).toEqual([
      'https://custom.example.com/api/v1/messages',
      'https://custom.example.com/api/v1/messages/count_tokens',
      'https://custom.example.com/api/v1/responses/compact',
      'https://custom.example.com/api/search',
      'https://custom.example.com/v1/chat/completions',
    ]);
  });

  test('customFetchModels uses modelsFetch.authStyle independently from the inference protocol', async () => {
    const { config: stored } = assertCustomUpstreamRecord(baseRecord);
    const record: UpstreamRecord = {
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
        'inbound.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: stubUpstreamModel({ upstreamModelId: 'claude' }),
        payload: { body: { model: 'claude', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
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
          for await (const _item of host.open(res.response.value)) { /* drain */ }
        }
      },
    );

    expect(observed).toEqual([
      { hostname: 'custom.example.com', authorization: 'Bearer sk-test', xApiKey: null },
      { hostname: 'custom.example.com', authorization: null, xApiKey: 'sk-test' },
    ]);
  });

  test('an empty apiKey sends neither Authorization, x-api-key, nor anthropic-version', async () => {
    const record: UpstreamRecord = {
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
      { 'inbound.headers': [], upstream: snapshot, model, payload: { model: 'local', messages: [{ role: 'user', content: 'hi' }] } },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value)) { /* drain */ }
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessages',
      {
        'inbound.headers': [],
        upstream: snapshot,
        model,
        payload: { body: { model: 'local', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
      },
      fetcher,
      async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value)) { /* drain */ }
        }
      },
    );

    expect(observed).toEqual([
      { auth: null, xApiKey: null, anthropicVersion: null },
      { auth: null, xApiKey: null, anthropicVersion: null },
    ]);
  });
});
