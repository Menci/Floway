import { vi } from 'vitest';

import { createChatGPTPipelines } from '../../src/pipelines/index.ts';
import { createChatGPTService } from '../../src/service.ts';
import type { ChatGPTAccountCredential, ChatGPTUpstreamState } from '../../src/state.ts';
import { createUpstreamStateRepoStub, type UpstreamStateRepoStub } from '../upstream-state-repo.ts';
import type { Fetcher, HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope, type Pipeline } from '@floway-dev/pipeline';
import { createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamEntryFacts,
  type UpstreamExitFacts,
  type UpstreamOperation,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const BASE_RECORD: UpstreamRecord = {
  id: 'chatgpt-pipeline',
  kind: 'chatgpt',
  name: 'ChatGPT',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { accounts: [{ email: null, chatgptAccountId: 'account', chatgptUserId: null, planType: 'plus' }] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

export const makeBaseAccount = (): ChatGPTAccountCredential => ({
  chatgptAccountId: 'account',
  refresh_token: 'refresh',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  state: 'active',
  state_updated_at: '2026-01-01T00:00:00.000Z',
  accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000, refreshedAt: new Date().toISOString() },
  quotaSnapshot: null,
});

export const DEFAULT_UPSTREAM = toUpstreamSnapshot(BASE_RECORD);
export const DEFAULT_MODEL = stubUpstreamModelSnapshot({ id: 'gpt-5.4' });
export const LITE_MODEL = stubUpstreamModelSnapshot({ id: 'gpt-5.4-lite', upstreamData: { useResponsesLite: true } });
export const IMAGE_MODEL = stubUpstreamModelSnapshot({ id: 'gpt-image-2', kind: 'image' });

export const CALLER_HEADERS: HttpHeaders = [
  ['authorization', 'caller-secret'],
  ['x-codex-turn-metadata', '{"turn_id":"caller-turn","session_id":"socket-session"}'],
  ['session-id', 'header-session'],
  ['x-private', 'discard'],
];

export interface ChatGPTHarness {
  state: ChatGPTUpstreamState;
  readonly repoStub: UpstreamStateRepoStub;
  readonly recordUpstreamMetric: ReturnType<typeof vi.fn<UpstreamRuntimeRepo['recordUpstreamMetric']>>;
  readonly runtimeRepo: UpstreamRuntimeRepo;
  readonly service: ReturnType<typeof createChatGPTService>;
  readonly pipelines: ReturnType<typeof createChatGPTPipelines>;
}

export const createChatGPTHarness = (accountOverrides: Partial<ChatGPTAccountCredential> = {}): ChatGPTHarness => {
  let state: ChatGPTUpstreamState = { accounts: [{ ...makeBaseAccount(), ...accountOverrides }] };
  const recordUpstreamMetric = vi.fn<UpstreamRuntimeRepo['recordUpstreamMetric']>(async () => {});
  const repoStub = createUpstreamStateRepoStub(
    () => ({ ...BASE_RECORD, state }),
    next => { state = next as ChatGPTUpstreamState; },
  );
  const runtimeRepo: UpstreamRuntimeRepo = {
    upstreams: repoStub,
    recordUpstreamMetric,
  };
  const service = createChatGPTService(() => runtimeRepo);
  const pipelines = createChatGPTPipelines(service);
  return {
    get state() { return state; },
    set state(value: ChatGPTUpstreamState) { state = value; },
    repoStub,
    recordUpstreamMetric,
    runtimeRepo,
    service,
    pipelines,
  };
};

export const responseChunk = (type: 'created' | 'completed', modelId = DEFAULT_MODEL.id): Uint8Array => new TextEncoder().encode(
  `event: response.${type}\ndata: ${JSON.stringify({
    type: `response.${type}`,
    response: {
      id: 'r',
      object: 'response',
      status: type === 'completed' ? 'completed' : 'in_progress',
      model: modelId,
      output: [],
      error: null,
      incomplete_details: null,
    },
  })}\n\n`,
);

export const codexEvents = (events: readonly Record<string, unknown>[], headers: HeadersInit = {}): Response =>
  new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, { headers });

export const decodeBodyText = (body: Parameters<Fetcher>[1]['body']): string => {
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (typeof body === 'string') return body;
  throw new TypeError('Expected serialized Uint8Array or string request body');
};

export const decodeBodyJson = (body: Parameters<Fetcher>[1]['body']): Record<string, unknown> =>
  JSON.parse(decodeBodyText(body)) as Record<string, unknown>;

export const runPipeline = async <Op extends UpstreamOperation>(
  pipeline: Pipeline<UpstreamEntryFacts<Op>, UpstreamExitFacts<Op>, UpstreamServices>,
  input: UpstreamEntryFacts<Op>,
  fetcher: Fetcher,
  options: {
    signal?: AbortSignal;
    onWaitUntil?: (work: Promise<unknown>) => void;
    readStream?: (outcome: UpstreamExitFacts<Op>['outcome'], host: ReturnType<typeof createHostScope>) => Promise<void>;
  } = {},
): Promise<{ answer: UpstreamExitFacts<Op>; detached: Promise<unknown>[] }> => {
  const detached: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: options.signal ?? new AbortController().signal,
    waitUntil: work => {
      detached.push(work);
      options.onWaitUntil?.(work);
    },
  });
  let answer: UpstreamExitFacts<Op>;
  try {
    const call = host.run(asEntry(pipeline), input, { services: createTestUpstreamServices(fetcher) });
    answer = await call;
    if (options.readStream !== undefined) await options.readStream(answer.outcome, host);
    host.discard(call);
  } finally {
    host.close();
  }
  return { answer, detached };
};
