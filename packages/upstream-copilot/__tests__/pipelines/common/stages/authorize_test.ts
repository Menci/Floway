import { afterEach, describe, expect, test, vi } from 'vitest';

import { copilotCommonFacts } from '../../../../src/pipelines/common/facts.ts';
import { createAuthorize } from '../../../../src/pipelines/common/stages/authorize.ts';
import { createCopilotRuntime, type CopilotRuntime } from '../../../../src/runtime.ts';
import { emptyCopilotUpstreamState, readCopilotUpstreamState } from '../../../../src/state.ts';
import { getHeader, HttpTransportError, type Fetcher, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import { revealSecret } from '@floway-dev/pipeline/transport';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamRecord, type UpstreamRuntimeRepo, type UpstreamSnapshot } from '@floway-dev/upstream';

const GITHUB_TOKEN = 'ghu_super_secret_pat_value';
const COPILOT_TOKEN = 'tid_super_secret_copilot_token';

const record: UpstreamRecord = {
  id: 'copilot-auth-stage',
  kind: 'copilot',
  name: 'Copilot Auth Stage',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-03-15T00:00:00.000Z',
  updatedAt: '2026-03-15T00:00:00.000Z',
  config: {
    githubHost: 'github.com',
    githubToken: GITHUB_TOKEN,
    user: { id: 1, login: 'tester', name: null, avatar_url: '' },
  },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

const quotaHeaders: HttpHeaders = [
  ['x-quota-snapshot-premium_interactions', 'ent=300&ov=0.0&ovPerm=false&rem=90.0&rst=2026-09-01T00%3A00%3A00Z&totRem=270'],
];

const createRepo = (options: { token?: string | null; saveStateError?: Error } = {}) => {
  const token = options.token === undefined ? COPILOT_TOKEN : options.token;
  let current = {
    ...record,
    version: 1,
    state: {
      ...emptyCopilotUpstreamState(),
      copilotToken: token === null
        ? null
        : { token, expiresAt: Math.floor(Date.now() / 1000) + 3600, baseUrl: 'https://copilot.test' },
    },
  };
  const recordUpstreamMetric = vi.fn(async () => {});
  const saveState = vi.fn(async (_id: string, mutate: (state: unknown, version: number) => unknown) => {
    if (options.saveStateError !== undefined) throw options.saveStateError;
    current = { ...current, state: readCopilotUpstreamState(mutate(current.state, current.version)) };
  });
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric,
    upstreams: {
      getById: async () => current,
      saveState,
    },
  };
  return { repo, saveState, recordUpstreamMetric, state: () => current.state };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('copilot.authorize stage', () => {
  test('wraps the bearer token in a Secret, redacts stringification, reveals exact header, and preserves response canary', async () => {
    const { repo } = createRepo();
    const runtime = createCopilotRuntime({ repo });
    const canary = createResponseCanary(copilotCommonFacts);

    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedFactKeys: string[] = [];

    const ending = canary.space.defineStage({
      name: 'capture-auth-request',
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
          upstream: required<UpstreamSnapshot>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
        },
      },
      async execute(facts) {
        observedUrl = facts['http.url'];
        observedHeaders = facts['http.headers'];
        observedFactKeys = Object.keys(facts);
        return { http: { status: 200, statusText: 'OK', headers: [], body: null } };
      },
    });

    const pipeline = canary.space.compose('test.authorize.secret', {
      entry: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        upstream: required<UpstreamSnapshot>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
        'copilot.dispatched': optional<true>(),
        [canary.key]: optional<symbol>(),
      },
      stages: [createAuthorize(runtime), canary.inject],
      ending,
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(asEntry(pipeline), {
      'http.url': '/v1/messages',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': new TextEncoder().encode('{}'),
      upstream: toUpstreamSnapshot(record),
    }, { services: createTestUpstreamServices() });

    try {
      const answer = await call;
      assertResponseCanary(answer, canary.token);
      expect(answer['copilot.dispatched']).toBe(true);
      expect(answer.http).toMatchObject({ status: 200, body: null });
      expect(observedUrl).toBe('https://copilot.test/v1/messages');
      expect(observedFactKeys).not.toContain('payload');

      const authHeader = getHeader(observedHeaders, 'authorization');
      if (authHeader === undefined || typeof authHeader === 'string') {
        throw new Error('Expected authorization header to be a Secret');
      }
      expect(String(authHeader)).toBe('[secret]');
      expect(JSON.stringify({ auth: authHeader })).toBe('{"auth":"[secret]"}');
      expect(revealSecret(authHeader)).toBe(`Bearer ${COPILOT_TOKEN}`);
      host.discard(call);
    } finally {
      host.close();
    }
  });

  test('logs detached quota persistence failure without leaking credentials while preserving client delivery, canary, and original error identity', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const persistError = new Error('quota DB write rejected');
    const { repo } = createRepo({ saveStateError: persistError });
    const runtime = createCopilotRuntime({ repo });
    const canary = createResponseCanary(copilotCommonFacts);

    const ending = canary.space.defineStage({
      name: 'quota-response-terminal',
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
          upstream: required<UpstreamSnapshot>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
        },
      },
      async execute() {
        return {
          http: {
            status: 200,
            statusText: 'OK',
            headers: quotaHeaders,
            body: null,
          },
        };
      },
    });

    const pipeline = canary.space.compose('test.authorize.detach-failure', {
      entry: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        upstream: required<UpstreamSnapshot>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
        'copilot.dispatched': optional<true>(),
        [canary.key]: optional<symbol>(),
      },
      stages: [createAuthorize(runtime), canary.inject],
      ending,
    });

    const background: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { background.push(work); },
    });
    const call = host.run(asEntry(pipeline), {
      'http.url': '/embeddings',
      'http.method': 'POST',
      'http.headers': [],
      'http.body': null,
      upstream: toUpstreamSnapshot(record),
    }, { services: createTestUpstreamServices() });

    try {
      const answer = await call;
      assertResponseCanary(answer, canary.token);
      expect(answer['copilot.dispatched']).toBe(true);
      expect(answer.http).toMatchObject({ status: 200, headers: quotaHeaders, body: null });
      host.discard(call);

      expect(background).toHaveLength(1);
      await expect(background[0]).rejects.toBe(persistError);

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
      expect(logged).toContain('copilot.authorize');
      expect(logged).toContain('Failed to persist Copilot quota');
      expect(logged).toContain(record.id);
      expect(logged).toContain(persistError.message);
      expect(logged).not.toContain(GITHUB_TOKEN);
      expect(logged).not.toContain(COPILOT_TOKEN);
    } finally {
      host.close();
    }
  });

  test('omits copilot.dispatched when authorization fails before inference or request is pre-aborted', async () => {
    const runAuth = async (fetcher: Fetcher, signal = new AbortController().signal, runtimeOverride?: CopilotRuntime) => {
      const { repo } = createRepo({ token: null });
      const runtime = runtimeOverride ?? createCopilotRuntime({ repo });
      let reachedTerminal = false;
      const ending = copilotCommonFacts.defineStage({
        name: 'unreachable-terminal',
        request: {
          needs: {
            'http.url': required<string>(),
            'http.method': required<string>(),
            'http.headers': required<HttpHeaders>(),
            'http.body': required<Uint8Array | null>(),
            upstream: required<UpstreamSnapshot>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            'http.error': optional<HttpStreamError>(),
          },
        },
        async execute() {
          reachedTerminal = true;
          return { http: null };
        },
      });
      const pipeline = copilotCommonFacts.compose('test.authorize.failure', {
        entry: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
          upstream: required<UpstreamSnapshot>(),
        },
        exit: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
          'copilot.dispatched': optional<true>(),
        },
        stages: [createAuthorize(runtime)],
        ending,
      });
      const host = createHostScope({ signal, waitUntil: () => {} });
      const call = host.run(asEntry(pipeline), {
        'http.url': '/v1/messages',
        'http.method': 'POST',
        'http.headers': [],
        'http.body': null,
        upstream: toUpstreamSnapshot(record),
      }, { services: createTestUpstreamServices(fetcher) });
      try {
        const answer = await call;
        host.discard(call);
        return { answer, reachedTerminal };
      } finally {
        host.close();
      }
    };

    const forbidden = await runAuth(async () => new Response('unauthorized', { status: 403 }));
    expect(forbidden.reachedTerminal).toBe(false);
    expect(forbidden.answer.http).toMatchObject({ status: 403 });
    expect(forbidden.answer['copilot.dispatched']).toBeUndefined();

    const transportErr = new HttpTransportError('token endpoint unreachable');
    const ioFailed = await runAuth(
      async () => { throw transportErr; },
      new AbortController().signal,
      {
        credentials: async () => ({
          ok: false,
          error: { kind: 'io', error: { kind: 'transport', cause: transportErr } },
          quotaTarget: null,
        }),
        observeQuota: async () => {},
        compressImage: async bytes => bytes,
        getModels: async () => [],
        runScheduledTask: async () => {},
      },
    );
    expect(ioFailed.reachedTerminal).toBe(false);
    expect(ioFailed.answer.http).toBeNull();
    expect(ioFailed.answer['http.error']).toMatchObject({ kind: 'transport', cause: transportErr });
    expect(ioFailed.answer['copilot.dispatched']).toBeUndefined();

    const preAborted = await runAuth(
      async () => { throw new Error('must not call fetcher'); },
      AbortSignal.abort(new Error('cancelled')),
    );
    expect(preAborted.reachedTerminal).toBe(false);
    expect(preAborted.answer.http).toBeNull();
    expect(preAborted.answer['http.error']).toMatchObject({ kind: 'abort' });
    expect(preAborted.answer['copilot.dispatched']).toBeUndefined();
  });
});
