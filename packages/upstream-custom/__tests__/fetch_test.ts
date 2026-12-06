import { describe, expect, test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { customFetchModels } from '../src/fetch.ts';
import { customUpstreamPlugin } from '../src/index.ts';
import { compile, createHostScope, type HostScope } from '@floway-dev/pipeline';
import { jsonResponse, sseResponse, stubUpstreamModel, stubUpstreamServices, withMockedFetch } from '@floway-dev/test-utils';
import {
  directFetcher,
  identityWrapUpstreamCall,
  toUpstreamSnapshot,
  type Fetcher,
  type UpstreamOp,
  type UpstreamPipelineEntryFacts,
  type UpstreamPipelineExitFacts,
  type UpstreamRecord,
} from '@floway-dev/upstream';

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
  facts: UpstreamPipelineEntryFacts<Op>,
  fetcher: Fetcher,
  onAnswer?: (answer: UpstreamPipelineExitFacts<Op>, host: HostScope) => void | Promise<void>,
): Promise<UpstreamPipelineExitFacts<Op>> => {
  const compiled = compile(customUpstreamPlugin.pipelines[op]!);
  const bgTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });
  let call: Promise<UpstreamPipelineExitFacts<Op>> | null = null;
  let answer!: UpstreamPipelineExitFacts<Op>;
  let completed = false;
  try {
    call = host.run(compiled, facts, { services: stubUpstreamServices({ fetcher: () => fetcher }) });
    answer = await call;
    if (onAnswer !== undefined) await onAnswer(answer, host);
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
  return answer;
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
        'http.headers': [],
        upstream: snapshot,
        model,
        payload: { body: { model: 'm-1', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
      },
      fetcher,
      async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const _item of host.openStream(answer.outcome.stream)) { /* drain */ }
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessagesCountTokens',
      {
        'http.headers': [],
        upstream: snapshot,
        model,
        payload: { body: { model: 'm-1', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
      },
      fetcher,
    );
    await runCustomPipeline(
      'openaiResponsesCompact',
      {
        'http.headers': [],
        upstream: snapshot,
        model,
        payload: { model: 'm-1', input: [] },
      },
      fetcher,
    );
    await runCustomPipeline(
      'alphaSearch',
      {
        'http.headers': [],
        upstream: snapshot,
        model,
        payload: { query: 'hi' },
      },
      fetcher,
    );
    await runCustomPipeline(
      'openaiChatCompletions',
      {
        'http.headers': [],
        upstream: snapshot,
        model,
        payload: { model: 'm-1', messages: [{ role: 'user', content: 'hi' }] },
      },
      fetcher,
      async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const _item of host.openStream(answer.outcome.stream)) { /* drain */ }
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
        await customFetchModels(config, { method: 'GET' }, { fetcher: directFetcher, wrapUpstreamCall: identityWrapUpstreamCall });
      },
    );

    await runCustomPipeline(
      'anthropicMessages',
      {
        'http.headers': [],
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
      async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const _item of host.openStream(answer.outcome.stream)) { /* drain */ }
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
      { 'http.headers': [], upstream: snapshot, model, payload: { model: 'local', messages: [{ role: 'user', content: 'hi' }] } },
      fetcher,
      async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const _item of host.openStream(answer.outcome.stream)) { /* drain */ }
        }
      },
    );
    await runCustomPipeline(
      'anthropicMessages',
      {
        'http.headers': [],
        upstream: snapshot,
        model,
        payload: { body: { model: 'local', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }, anthropicBeta: [] },
      },
      fetcher,
      async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const _item of host.openStream(answer.outcome.stream)) { /* drain */ }
        }
      },
    );

    expect(observed).toEqual([
      { auth: null, xApiKey: null, anthropicVersion: null },
      { auth: null, xApiKey: null, anthropicVersion: null },
    ]);
  });
});
