import type { CustomUpstreamConfig } from '../src/config.ts';
import type { FetchInit, Fetcher } from '@floway-dev/http';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import { createTestUpstreamServices, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type {
  UpstreamEntryFacts,
  UpstreamModelSnapshot,
  UpstreamOperation,
  UpstreamPipeline,
  UpstreamRecord,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const baseConfig: CustomUpstreamConfig = {
  apiKey: 'wire-key',
  baseUrl: 'https://custom.test/prefix/',
  endpoints: {},
  pathOverrides: {
    '/messages': '/anthropic',
    '/responses': '/custom-responses',
    '/v1beta/models': '/gemini/models',
  },
  ingressHeadersRules: [{ key: 'x-test-route', value: 'provider-route' }],
  modelsFetch: { enabled: false, authStyle: 'bearer' },
};

export const baseUpstream: UpstreamSnapshot = stubUpstreamSnapshot({
  id: 'custom-test',
  kind: 'custom',
  name: 'Custom',
  config: baseConfig,
});

export const baseModel: UpstreamModelSnapshot = stubUpstreamModelSnapshot({
  id: 'public-model',
  upstreamModelId: 'native-model',
  kind: 'chat',
  endpoints: {},
  enabledFlags: [],
  limits: {},
});

export const baseRecord = (configOverrides: Record<string, unknown> = {}): UpstreamRecord => ({
  id: 'up_custom',
  kind: 'custom',
  name: 'Custom Provider',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: true, authStyle: 'bearer' },
    ...configOverrides,
  },
});

export const runPipeline = <Op extends UpstreamOperation>(
  pipeline: UpstreamPipeline<Op, UpstreamServices>,
  facts: UpstreamEntryFacts<Op>,
  fetcher: Fetcher,
  signal = new AbortController().signal,
) => {
  const background: Promise<unknown>[] = [];
  const host = createHostScope({ signal, waitUntil: work => { background.push(work); } });
  const call = host.run(asEntry(pipeline), facts, {
    services: createTestUpstreamServices(fetcher),
  });
  return { host, call, background };
};

export const decodeJsonBody = ({ body }: FetchInit): unknown => {
  if (!(body instanceof Uint8Array)) throw new Error('Expected serialized Uint8Array JSON body');
  return JSON.parse(new TextDecoder().decode(body));
};

export const decodeMultipartBody = async ({ body, headers }: FetchInit): Promise<FormData> => {
  if (!(body instanceof Uint8Array)) throw new Error('Expected serialized multipart bytes');
  const contentType = new Headers(headers).get('content-type');
  if (!contentType?.startsWith('multipart/form-data; boundary=')) {
    throw new Error(`Expected multipart/form-data Content-Type, got ${String(contentType)}`);
  }
  return await new Response(new Uint8Array(body), { headers: { 'content-type': contentType } }).formData();
};

export const sseBody = (body: string): Response =>
  new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
