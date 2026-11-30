import { afterEach, describe, expect, test, vi } from 'vitest';

import { chatgptFactsFor } from '../../../../src/pipelines/common/facts.ts';
import { createAuthorizeAndRetryStage } from '../../../../src/pipelines/common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../../../src/pipelines/common/stages/authorize.ts';
import { alphaSearchDial } from '../../../../src/pipelines/search/alpha-search/stages/dial.ts';
import { createChatGPTHarness, DEFAULT_MODEL, DEFAULT_UPSTREAM, runPipeline } from '../../helpers.ts';
import { getHeader, HttpTransportError, type Fetcher, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, secret } from '@floway-dev/pipeline';
import { revealSecret } from '@floway-dev/pipeline/transport';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, RESPONSE_CANARY_KEY } from '@floway-dev/test-utils';
import type { UpstreamModelSnapshot, UpstreamOutcome, UpstreamPayload, UpstreamSnapshot } from '@floway-dev/upstream';

afterEach(() => vi.restoreAllMocks());

describe('chatgpt.authorizeAndRetry', () => {
  test('wraps the bearer token as a Secret<string>, releases payload before retry/terminal, redacts on serialization, and preserves response canary', async () => {
    const harness = createChatGPTHarness({
      accessToken: { token: 'super-secret-access', expiresAt: Date.now() + 3_600_000, refreshedAt: new Date().toISOString() },
    });
    const canary = createResponseCanary(chatgptFactsFor<'alphaSearch'>());
    let capturedHeaders: HttpHeaders | undefined;
    let capturedBody: Uint8Array | null | undefined;
    let payloadPresent: boolean | undefined;

    const terminal = canary.space.defineStage({
      name: 'test.terminal',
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
        capturedHeaders = facts['http.headers'];
        capturedBody = facts['http.body'];
        payloadPresent = 'payload' in facts;
        return {
          http: {
            status: 200,
            statusText: 'OK',
            headers: [['x-codex-primary-used-percent', '25']],
            body: new TextEncoder().encode(JSON.stringify({ results: [] })),
          },
        };
      },
    });

    const pipeline = canary.space.compose('test.authSecret', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'alphaSearch'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
        [RESPONSE_CANARY_KEY]: optional<symbol>(),
      },
      stages: [
        createAuthorizeStage<'alphaSearch'>(harness.service),
        alphaSearchDial,
        createAuthorizeAndRetryStage(harness.service),
        canary.inject,
      ],
      ending: terminal,
    });

    const detached: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { detached.push(work); },
    });
    try {
      const call = host.run(asEntry(pipeline), {
        'http.headers': [['content-type', 'application/json']],
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: { id: 's1', query: 'secret-check' },
      }, { services: createTestUpstreamServices() });
      const answer = await call;
      expect(answer.http?.status).toBe(200);
      assertResponseCanary(answer, canary.token);
      host.discard(call);
    } finally {
      host.close();
    }
    await Promise.all(detached);

    expect(payloadPresent).toBe(false);
    expect(capturedBody).toBeInstanceOf(Uint8Array);
    const authHeader = getHeader(capturedHeaders!, 'authorization');
    expect(typeof authHeader).not.toBe('string');
    if (authHeader === undefined || typeof authHeader === 'string') throw new Error('Expected Secret authorization header');
    expect(String(authHeader)).toBe('[secret]');
    expect(JSON.stringify(authHeader)).toBe('"[secret]"');
    expect(revealSecret(authHeader)).toBe('Bearer super-secret-access');
    expect(getHeader(capturedHeaders!, 'chatgpt-account-id')).toBe('account');
  });

  test('discards the first attempt call on 401 before retrying with identical body bytes and preserving attempt 2 canary', async () => {
    const harness = createChatGPTHarness();
    const canary = createResponseCanary(chatgptFactsFor<'alphaSearch'>());
    const attempts: { bearer: string; body: Uint8Array | null }[] = [];
    let attemptOneBodyClosed = false;
    let attemptOneBodyClosedBeforeOAuth = false;

    const terminal = canary.space.defineStage({
      name: 'test.retryTerminal',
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
      async execute(facts, scope) {
        const authHeader = getHeader(facts['http.headers'], 'authorization');
        if (authHeader === undefined || typeof authHeader === 'string') throw new Error('Expected Secret header');
        attempts.push({ bearer: revealSecret(authHeader), body: facts['http.body'] });
        if (attempts.length === 1) {
          const bodyStream = scope.createStream(async function* () {
            try {
              yield { ok: true, value: new TextEncoder().encode(JSON.stringify({ error: { code: 'expired_token', message: 'Expired' } })) };
            } finally {
              attemptOneBodyClosed = true;
            }
          });
          return {
            http: { status: 401, statusText: 'Unauthorized', headers: [['content-type', 'application/json']], body: bodyStream },
          };
        }
        return {
          http: { status: 200, statusText: 'OK', headers: [['x-attempt', '2']], body: new TextEncoder().encode(JSON.stringify({ results: [] })) },
        };
      },
    });

    const pipeline = canary.space.compose('test.retryDiscard', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'alphaSearch'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
        [RESPONSE_CANARY_KEY]: optional<symbol>(),
      },
      stages: [
        createAuthorizeStage<'alphaSearch'>(harness.service),
        alphaSearchDial,
        createAuthorizeAndRetryStage(harness.service),
        canary.inject,
      ],
      ending: terminal,
    });

    const oauthFetcher: Fetcher = async url => {
      expect(url).toContain('/oauth/token');
      attemptOneBodyClosedBeforeOAuth = attemptOneBodyClosed;
      return Response.json({ access_token: 'refreshed-access', refresh_token: 'rotated-refresh', expires_in: 3600 });
    };

    const detached: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { detached.push(work); },
    });
    try {
      const call = host.run(asEntry(pipeline), {
        'http.headers': [['content-type', 'application/json']],
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: { id: 's1', query: 'retry-check' },
      }, { services: createTestUpstreamServices(oauthFetcher) });
      const answer = await call;
      expect(answer.http?.status).toBe(200);
      expect(getHeader(answer.http!.headers, 'x-attempt')).toBe('2');
      assertResponseCanary(answer, canary.token);
      host.discard(call);
    } finally {
      host.close();
    }
    await Promise.all(detached);

    expect(attempts).toHaveLength(2);
    expect(attemptOneBodyClosedBeforeOAuth).toBe(true);
    expect(attempts[0]!.bearer).toBe('Bearer access');
    expect(attempts[1]!.bearer).toBe('Bearer refreshed-access');
    expect(attempts[1]!.body).toBe(attempts[0]!.body);
  });

  test('aborts and discards attempt 1 when the 401 body stream aborts mid-read without retrying', async () => {
    const harness = createChatGPTHarness();
    const controller = new AbortController();
    const transport = vi.fn<Fetcher>(async (_url, init) => new Response(new ReadableStream<Uint8Array>({
      pull(streamController) {
        init.signal?.addEventListener('abort', () => streamController.error(init.signal?.reason), { once: true });
        controller.abort(new Error('client closed during 401 body'));
      },
    }), { status: 401, headers: { 'content-type': 'application/json' } }));

    const { answer, detached } = await runPipeline(
      harness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'abort-401-body' } },
      transport,
      { signal: controller.signal },
    );
    await Promise.all(detached);

    expect(transport).toHaveBeenCalledOnce();
    expect(answer).toEqual({
      http: null,
      outcome: { kind: 'error', source: 'local', error: { error: { type: 'api_error', message: 'Upstream request cancelled' } } },
    });
  });

  test('threads scope.signal through OAuth refresh and returns local 499 when aborted mid-refresh', async () => {
    const harness = createChatGPTHarness({ accessToken: null });
    const controller = new AbortController();
    let seenOAuthSignal: AbortSignal | null | undefined;
    const transport = vi.fn<Fetcher>((url, init) => {
      expect(url).toContain('/oauth/token');
      seenOAuthSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        controller.abort(new Error('client disconnected'));
      });
    });

    const { answer, detached } = await runPipeline(
      harness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'hi' } },
      transport,
      { signal: controller.signal },
    );
    await Promise.all(detached);

    expect(seenOAuthSignal?.aborted).toBe(true);
    expect(answer).toEqual({
      http: null,
      outcome: { kind: 'error', source: 'local', error: { error: { type: 'api_error', message: 'Upstream request cancelled' } } },
    });
  });

  test.each([
    ['transport error', () => Promise.reject(new HttpTransportError(new Error('oauth socket reset'))), /oauth socket reset/],
    ['HTTP 503', async () => new Response('<html>503</html>', { status: 503 }), /returned 503/],
    ['non-JSON 200', async () => new Response('<html>not json</html>', { status: 200 }), /non-JSON/],
  ] as const)('converts transient OAuth refresh %s into upstream ProtocolError instead of panicking', async (_label, oauthHandler, messagePattern) => {
    // Initial refresh path
    const initialHarness = createChatGPTHarness({ accessToken: null });
    const initial = await runPipeline(
      initialHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'hi' } },
      url => url.includes('/oauth/token') ? oauthHandler() : Promise.reject(new Error('unexpected data-plane call')),
    );
    expect(initial.answer.http).toBeNull();
    expect(initial.answer.outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { type: 'api_error', message: expect.stringMatching(messagePattern) } },
    });

    // 401 retry refresh path
    const retryHarness = createChatGPTHarness();
    let dataPlaneCalls = 0;
    const retried = await runPipeline(
      retryHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'hi' } },
      url => {
        if (url.includes('/oauth/token')) return oauthHandler();
        dataPlaneCalls += 1;
        return Promise.resolve(Response.json({ error: { code: 'expired_token', message: 'Expired' } }, { status: 401 }));
      },
    );
    expect(dataPlaneCalls).toBe(1);
    expect(retried.answer.http).toBeNull();
    expect(retried.answer.outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { type: 'api_error', message: expect.stringMatching(messagePattern) } },
    });
  });

  test('re-checks scope.signal.aborted after 401 token refresh before issuing retry and returns local 499', async () => {
    const harness = createChatGPTHarness();
    const controller = new AbortController();
    let dataPlaneCalls = 0;

    // Abort right as the rotated refresh token finishes persisting so the OAuth
    // HTTP call itself succeeded but the caller disconnected before Attempt #2.
    const originalSaveState = harness.repoStub.saveState.getMockImplementation()!;
    harness.repoStub.saveState.mockImplementation(async (id, mutate) => {
      await originalSaveState(id, mutate);
      if (harness.state.accounts[0]?.refresh_token === 'rotated-before-abort') {
        controller.abort(new Error('aborted after refresh'));
      }
    });

    const fetcher: Fetcher = async url => {
      if (url.includes('/oauth/token')) {
        return Response.json({ access_token: 'fresh-access', refresh_token: 'rotated-before-abort', expires_in: 3600 });
      }
      dataPlaneCalls += 1;
      return Response.json({ error: { code: 'expired_token', message: 'Expired' } }, { status: 401 });
    };

    const { answer, detached } = await runPipeline(
      harness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'hi' } },
      fetcher,
      { signal: controller.signal },
    );
    await Promise.all(detached);

    expect(dataPlaneCalls).toBe(1);
    expect(harness.state.accounts[0]?.refresh_token).toBe('rotated-before-abort');
    expect(answer).toEqual({
      http: null,
      outcome: { kind: 'error', source: 'local', error: { error: { type: 'api_error', message: 'Upstream request cancelled' } } },
    });
  });

  test('detached quota and access-only persistence log failures without credentials and rethrow original error to waitUntil', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secretAccess = 'tok_secret_access_999';
    const secretRefresh = 'tok_secret_refresh_888';

    // 1. Quota persistence failure path (with canary verification)
    const quotaFailure = new Error('quota storage unavailable');
    const quotaHarness = createChatGPTHarness({
      accessToken: { token: secretAccess, expiresAt: Date.now() + 3_600_000, refreshedAt: new Date().toISOString() },
      refresh_token: secretRefresh,
    });
    const canary = createResponseCanary(chatgptFactsFor<'alphaSearch'>());
    const quotaService = {
      ...quotaHarness.service,
      observeQuota: async () => { throw quotaFailure; },
    };

    const okTerminal = canary.space.defineStage({
      name: 'test.okTerminal',
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
        },
      },
      return: { provides: { http: required<HttpResponseFact | null>(), 'http.error': optional<HttpStreamError>() } },
      async execute() {
        return {
          http: {
            status: 200,
            statusText: 'OK',
            headers: [['x-codex-primary-used-percent', '50']],
            body: new TextEncoder().encode(JSON.stringify({ results: [] })),
          },
        };
      },
    });
    const quotaPipeline = canary.space.compose('test.quotaDetach', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'alphaSearch'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
        [RESPONSE_CANARY_KEY]: optional<symbol>(),
      },
      stages: [
        createAuthorizeStage<'alphaSearch'>(quotaService),
        alphaSearchDial,
        createAuthorizeAndRetryStage(quotaService),
        canary.inject,
      ],
      ending: okTerminal,
    });

    const quotaObserved: Promise<unknown>[] = [];
    const host1 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { quotaObserved.push(work.catch((cause: unknown) => cause)); },
    });
    try {
      const call = host1.run(asEntry(quotaPipeline), {
        'http.headers': [],
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: { id: 's1', query: 'quota-fail' },
      }, { services: createTestUpstreamServices() });
      const answer = await call;
      expect(answer.http?.status).toBe(200);
      assertResponseCanary(answer, canary.token);
      host1.discard(call);
    } finally {
      host1.close();
    }
    expect(await Promise.all(quotaObserved)).toEqual([quotaFailure]);

    // 2. Access-only 401 terminal write failure path
    const termFailure = new Error('terminal state write failed');
    const accessOnlyHarness = createChatGPTHarness({
      refresh_token: null,
      accessToken: { token: secretAccess, expiresAt: Date.now() + 3_600_000, refreshedAt: new Date().toISOString() },
    });
    accessOnlyHarness.repoStub.saveState.mockRejectedValueOnce(termFailure);
    const termObserved: Promise<unknown>[] = [];
    const body = { error: { code: 'token_invalidated', message: 'Re-import required' } };
    const { answer } = await runPipeline(
      accessOnlyHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'hi' } },
      async () => Response.json(body, { status: 401, headers: { 'x-upstream-result': 'denied' } }),
      { onWaitUntil: work => { termObserved.push(work.catch((cause: unknown) => cause)); } },
    );
    expect(answer.http?.status).toBe(401);
    expect(getHeader(answer.http!.headers, 'x-upstream-result')).toBe('denied');
    expect(answer.outcome).toEqual({ kind: 'error', source: 'upstream', error: body });
    expect(await Promise.all(termObserved)).toEqual([termFailure]);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    const logged = warnSpy.mock.calls.flat().map(part => String(part)).join(' ');
    expect(logged).toContain('Failed to persist ChatGPT quota');
    expect(logged).toContain('Failed to persist ChatGPT credential termination');
    expect(logged).not.toContain(secretAccess);
    expect(logged).not.toContain(secretRefresh);
    expect(logged).not.toContain('Bearer ');
  });

  test('a 401 over the 1 MiB error body budget fails loudly with RangeError before retry', async () => {
    const harness = createChatGPTHarness();
    const transport = vi.fn<Fetcher>(async () => new Response('a'.repeat(1024 * 1024 + 1), { status: 401 }));
    await expect(runPipeline(
      harness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'hi' } },
      transport,
    )).rejects.toThrow(RangeError);
    expect(transport).toHaveBeenCalledOnce();
  });

  test('authorize stage checks abort immediately before touching repo or fetcher', async () => {
    const harness = createChatGPTHarness();
    const authorize = createAuthorizeStage<'alphaSearch'>(harness.service);
    expect(authorize.name).toBe('chatgpt.authorize');
    const transport = vi.fn<Fetcher>();
    const { answer } = await runPipeline(
      harness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'hi' } },
      transport,
      { signal: AbortSignal.abort(new Error('already aborted')) },
    );
    expect(answer).toEqual({
      http: null,
      outcome: { kind: 'error', source: 'local', error: { error: { type: 'api_error', message: 'Upstream request cancelled' } } },
    });
    expect(transport).not.toHaveBeenCalled();
    expect(harness.repoStub.getById).not.toHaveBeenCalled();
  });

  test('sole-waiter abort during saveState keeps inFlight live for coalescing and hands persistence completion/failure to waitUntil', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Initial authorize: sole waiter aborts during saveState; concurrent waiter coalesces and receives persisted token.
    const commitHarness = createChatGPTHarness({ accessToken: null });
    let oauthCalls = 0;
    let notifySaveStarted!: () => void;
    const saveStarted = new Promise<void>(resolve => { notifySaveStarted = resolve; });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    const realCommitSave = commitHarness.repoStub.saveState.getMockImplementation()!;
    let heldFirstSave = false;
    commitHarness.repoStub.saveState.mockImplementation(async (id, mutate) => {
      if (!heldFirstSave) {
        heldFirstSave = true;
        notifySaveStarted();
        await saveGate;
      }
      await realCommitSave(id, mutate);
    });

    const seenBearers: string[] = [];
    const commitFetcher: Fetcher = async (url, init) => {
      if (url.includes('/oauth/token')) {
        oauthCalls += 1;
        return Response.json({ access_token: 'at_persisted', refresh_token: 'rt_persisted', expires_in: 3600 });
      }
      seenBearers.push(new Headers(init.headers).get('authorization') ?? '');
      return new Response('ok');
    };

    const controller1 = new AbortController();
    const waitUntil1: Promise<unknown>[] = [];
    const req1Promise = runPipeline(
      commitHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's1', query: 'first' } },
      commitFetcher,
      { signal: controller1.signal, onWaitUntil: work => { waitUntil1.push(work); } },
    );
    await saveStarted;

    // Abort while saveState is in flight; req1 exits cleanly without "scope has exited".
    controller1.abort(new Error('client 1 disconnected during saveState'));
    const req1 = await req1Promise;
    expect(req1.answer).toEqual({
      http: null,
      outcome: { kind: 'error', source: 'local', error: { error: { type: 'api_error', message: 'Upstream request cancelled' } } },
    });

    // Launch req2 while saveState is still paused; it must coalesce onto the committing entry without re-refreshing.
    const req2Promise = runPipeline(
      commitHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's2', query: 'second' } },
      commitFetcher,
    );
    await Promise.resolve();
    releaseSave();

    const req2 = await req2Promise;
    await Promise.all(req2.detached);
    await Promise.all(waitUntil1);
    expect(req2.answer.http?.status).toBe(200);
    expect(oauthCalls).toBe(1);
    expect(seenBearers).toEqual(['Bearer at_persisted']);
    expect(commitHarness.state.accounts[0]).toMatchObject({ refresh_token: 'rt_persisted', accessToken: { token: 'at_persisted' } });

    // 2. Initial authorize: sole waiter aborts during saveState and saveState rejects -> waitUntil receives original error.
    const failHarness = createChatGPTHarness({ accessToken: null, refresh_token: 'secret_rt_initial' });
    const initialDbError = new Error('D1 saveState failed during authorize');
    let notifyFailSave!: () => void;
    const failSaveStarted = new Promise<void>(resolve => { notifyFailSave = resolve; });
    let releaseFailSave!: () => void;
    const failSaveGate = new Promise<void>(resolve => { releaseFailSave = resolve; });
    failHarness.repoStub.saveState.mockImplementationOnce(async () => {
      notifyFailSave();
      await failSaveGate;
      throw initialDbError;
    });

    const failController = new AbortController();
    const failWaitUntil: Promise<unknown>[] = [];
    const failReqPromise = runPipeline(
      failHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's3', query: 'fail' } },
      async url => {
        expect(url).toContain('/oauth/token');
        return Response.json({ access_token: 'secret_at_initial', refresh_token: 'secret_rt_initial_v2', expires_in: 3600 });
      },
      { signal: failController.signal, onWaitUntil: work => { failWaitUntil.push(work.catch((cause: unknown) => cause)); } },
    );
    await failSaveStarted;
    failController.abort(new Error('client aborted during failing saveState'));
    const failReq = await failReqPromise;
    expect(failReq.answer.http).toBeNull();
    releaseFailSave();
    expect(await Promise.all(failWaitUntil)).toEqual([initialDbError]);

    // 3. 401 retry (authorizeAndRetry): sole waiter aborts during rotated saveState and saveState rejects -> waitUntil receives original error.
    const retryHarness = createChatGPTHarness({ refresh_token: 'secret_rt_retry' });
    const retryDbError = new Error('D1 saveState failed during 401 retry');
    let notifyRetrySave!: () => void;
    const retrySaveStarted = new Promise<void>(resolve => { notifyRetrySave = resolve; });
    let releaseRetrySave!: () => void;
    const retrySaveGate = new Promise<void>(resolve => { releaseRetrySave = resolve; });
    const realRetrySave = retryHarness.repoStub.saveState.getMockImplementation()!;
    let retrySaveCount = 0;
    retryHarness.repoStub.saveState.mockImplementation(async (id, mutate) => {
      retrySaveCount += 1;
      // Save #1 is invalidateChatGPTAccessToken; Save #2 is persistChatGPTRefreshTokenRotation.
      if (retrySaveCount === 2) {
        notifyRetrySave();
        await retrySaveGate;
        throw retryDbError;
      }
      await realRetrySave(id, mutate);
    });

    let retryDataPlaneCalls = 0;
    const retryController = new AbortController();
    const retryWaitUntil: Promise<unknown>[] = [];
    const retryReqPromise = runPipeline(
      retryHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 's4', query: 'retry-save-abort' } },
      async url => {
        if (url.includes('/oauth/token')) {
          return Response.json({ access_token: 'secret_at_retry', refresh_token: 'secret_rt_retry_v2', expires_in: 3600 });
        }
        retryDataPlaneCalls += 1;
        return Response.json({ error: { code: 'expired_token', message: 'Expired' } }, { status: 401 });
      },
      { signal: retryController.signal, onWaitUntil: work => { retryWaitUntil.push(work.catch((cause: unknown) => cause)); } },
    );
    await retrySaveStarted;
    retryController.abort(new Error('client aborted during 401 retry saveState'));
    const retryReq = await retryReqPromise;
    expect(retryReq.answer.http).toBeNull();
    expect(retryDataPlaneCalls).toBe(1);
    releaseRetrySave();
    expect(await Promise.all(retryWaitUntil)).toEqual([retryDbError]);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    const logged = warnSpy.mock.calls.flat().map(part => String(part)).join(' ');
    expect(logged).toContain('Failed to persist ChatGPT refreshed credentials');
    expect(logged).not.toContain('secret_rt_initial');
    expect(logged).not.toContain('secret_at_initial');
    expect(logged).not.toContain('secret_rt_retry');
    expect(logged).not.toContain('secret_at_retry');
    expect(logged).not.toContain('Bearer ');
  });

  test('sole-waiter abort on the microtask cusp right after /oauth/token resolves preserves inFlight coalescing and waitUntil error propagation', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Cusp abort followed by successful saveState commit + concurrent caller coalescing.
    const commitHarness = createChatGPTHarness({ accessToken: null });
    let oauthCalls = 0;
    let notifyOAuthEntered!: () => void;
    const oauthEntered = new Promise<void>(resolve => { notifyOAuthEntered = resolve; });
    let resolveOAuth!: (response: Response) => void;
    let notifySaveEntered!: () => void;
    const saveEntered = new Promise<void>(resolve => { notifySaveEntered = resolve; });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    const realSave = commitHarness.repoStub.saveState.getMockImplementation()!;
    let heldSave = false;
    commitHarness.repoStub.saveState.mockImplementation(async (id, mutate) => {
      if (!heldSave) {
        heldSave = true;
        notifySaveEntered();
        await saveGate;
      }
      await realSave(id, mutate);
    });

    const seenBearers: string[] = [];
    const cuspFetcher: Fetcher = (url, init) => {
      if (url.includes('/oauth/token')) {
        oauthCalls += 1;
        notifyOAuthEntered();
        return new Promise<Response>(resolve => { resolveOAuth = resolve; });
      }
      seenBearers.push(new Headers(init.headers).get('authorization') ?? '');
      return Promise.resolve(new Response('ok'));
    };

    const controller1 = new AbortController();
    const waitUntil1: Promise<unknown>[] = [];
    const req1Promise = runPipeline(
      commitHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 'c1', query: 'cusp-1' } },
      cuspFetcher,
      { signal: controller1.signal, onWaitUntil: work => { waitUntil1.push(work); } },
    );
    await oauthEntered;

    // Resolve /oauth/token HTTP 200 and abort synchronously before the continuation microtask marks 'persisting'.
    resolveOAuth(Response.json({ access_token: 'at_cusp', refresh_token: 'rt_cusp', expires_in: 3600 }));
    controller1.abort(new Error('aborted on microtask cusp'));

    const req1 = await req1Promise;
    expect(req1.answer).toEqual({
      http: null,
      outcome: { kind: 'error', source: 'local', error: { error: { type: 'api_error', message: 'Upstream request cancelled' } } },
    });

    // Wait for the cusp continuation to enter saveState; req2 joins the live inFlight entry.
    await saveEntered;
    const req2Promise = runPipeline(
      commitHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 'c2', query: 'cusp-2' } },
      cuspFetcher,
    );
    await Promise.resolve();
    releaseSave();

    const req2 = await req2Promise;
    await Promise.all(req2.detached);
    await Promise.all(waitUntil1);
    expect(req2.answer.http?.status).toBe(200);
    expect(oauthCalls).toBe(1);
    expect(seenBearers).toEqual(['Bearer at_cusp']);
    expect(commitHarness.state.accounts[0]).toMatchObject({ refresh_token: 'rt_cusp', accessToken: { token: 'at_cusp' } });

    // 2. Cusp abort followed by saveState failure -> waitUntil observes exact persistence error without credentials in logs.
    const failHarness = createChatGPTHarness({ accessToken: null, refresh_token: 'secret_rt_cusp_fail' });
    const cuspDbError = new Error('D1 failed after microtask cusp');
    let notifyFailOAuth!: () => void;
    const failOAuthEntered = new Promise<void>(resolve => { notifyFailOAuth = resolve; });
    let resolveFailOAuth!: (response: Response) => void;
    failHarness.repoStub.saveState.mockRejectedValueOnce(cuspDbError);

    const failController = new AbortController();
    const failWaitUntil: Promise<unknown>[] = [];
    const failReqPromise = runPipeline(
      failHarness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 'c3', query: 'cusp-fail' } },
      url => {
        expect(url).toContain('/oauth/token');
        notifyFailOAuth();
        return new Promise<Response>(resolve => { resolveFailOAuth = resolve; });
      },
      { signal: failController.signal, onWaitUntil: work => { failWaitUntil.push(work.catch((cause: unknown) => cause)); } },
    );
    await failOAuthEntered;
    resolveFailOAuth(Response.json({ access_token: 'secret_at_cusp_fail', refresh_token: 'secret_rt_cusp_v2', expires_in: 3600 }));
    failController.abort(new Error('aborted on failing microtask cusp'));

    const failReq = await failReqPromise;
    expect(failReq.answer.http).toBeNull();
    expect(await Promise.all(failWaitUntil)).toEqual([cuspDbError]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls.flat().map(part => String(part)).join(' ');
    expect(logged).toContain('Failed to persist ChatGPT refreshed credentials');
    expect(logged).not.toContain('secret_rt_cusp_fail');
    expect(logged).not.toContain('secret_at_cusp_fail');
    expect(logged).not.toContain('Bearer ');
  });

  test('access-only 401 terminates the credential, clears accessToken, and preserves the upstream 401 verbatim', async () => {
    const harness = createChatGPTHarness({
      refresh_token: null,
      accessToken: { token: 'at_access_only', expiresAt: Date.now() + 3_600_000, refreshedAt: new Date().toISOString() },
    });
    const body = { error: { code: 'token_invalidated', message: 'Session ended by user' } };
    const { answer, detached } = await runPipeline(
      harness.pipelines.alphaSearch,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 'ao-1', query: 'access-only' } },
      async () => Response.json(body, { status: 401, headers: { 'x-upstream-result': 'denied' } }),
    );
    await Promise.all(detached);

    expect(answer.http?.status).toBe(401);
    expect(getHeader(answer.http!.headers, 'x-upstream-result')).toBe('denied');
    expect(answer.outcome).toEqual({ kind: 'error', source: 'upstream', error: body });
    expect(harness.state.accounts[0]).toMatchObject({
      state: 'session_terminated',
      state_message: 'Session ended by user',
      accessToken: null,
    });
  });

  test('observeQuota throws TypeError when a response header carries a non-string value', async () => {
    const harness = createChatGPTHarness();
    const space = chatgptFactsFor<'alphaSearch'>();
    const badHeaderTerminal = space.defineStage({
      name: 'test.secretResponseHeader',
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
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
            headers: [['x-codex-primary-used-percent', secret('25')]],
            body: null,
          },
        };
      },
    });
    const pipeline = space.compose('test.observeQuotaNonString', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'alphaSearch'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      },
      stages: [
        createAuthorizeStage<'alphaSearch'>(harness.service),
        alphaSearchDial,
        createAuthorizeAndRetryStage(harness.service),
      ],
      ending: badHeaderTerminal,
    });

    await expect(runPipeline(
      pipeline,
      { 'http.headers': [], upstream: DEFAULT_UPSTREAM, model: DEFAULT_MODEL, payload: { id: 'hdr-1', query: 'bad-header' } },
      async () => { throw new Error('unused'); },
    )).rejects.toThrow(new TypeError('Expected a string ChatGPT response header value for x-codex-primary-used-percent'));
  });
});
