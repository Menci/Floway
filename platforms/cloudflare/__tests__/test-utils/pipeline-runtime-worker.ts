import assert from 'node:assert/strict';

import { Hono, type ExecutionContext } from 'hono';

import { compile, compose, createHostScope, defineSpace, defineTerminal, required, service } from '@floway-dev/pipeline';
import { createOAuthFlightRegistry } from '@floway-dev/upstream';
import { OAuthRefreshTimeoutError } from '@floway-dev/upstream/testing';

interface UpstreamEnv {
  readonly UPSTREAM: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
}

interface RunnerEnv {
  readonly SUBJECT: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
}

const delay = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

// --- Upstream service worker (separate IoContext) ---
let upstreamRefreshCount = 0;

export const upstreamWorker = {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const mode = url.searchParams.get('mode') ?? 'slow';
    if (mode === 'slow') {
      await delay(80, req.signal);
      upstreamRefreshCount += 1;
      return Response.json({
        accessToken: `tok_${upstreamRefreshCount}`,
        refreshCalls: upstreamRefreshCount,
      });
    }
    if (mode === 'hung') {
      await delay(5_000, req.signal);
      return Response.json({ accessToken: 'never', refreshCalls: upstreamRefreshCount });
    }
    upstreamRefreshCount += 1;
    return Response.json({
      accessToken: `recovered_${upstreamRefreshCount}`,
      refreshCalls: upstreamRefreshCount,
    });
  },
};

// --- Subject worker (runs Floway pipeline kernel, OAuth single-flight, and WeakMap bindings) ---
const registry = createOAuthFlightRegistry({ timeoutMs: 120 });

interface FlightRq {
  readonly key: string;
  readonly mode: string;
  readonly useDetach: boolean;
}

interface FlightRs {
  readonly accessToken: string;
  readonly refreshCalls: number;
  readonly inFlightDuringCall: number;
}

interface FlightServices {
  readonly upstream: UpstreamEnv['UPSTREAM'];
}

const flightSpace = defineSpace<FlightRq, FlightRs, FlightServices>();

const flightEntry = compile(compose({
  name: 'cloudflare:runtime-test',
  spaces: [flightSpace],
  request: { key: required, mode: required, useDetach: required },
  response: { accessToken: required, refreshCalls: required, inFlightDuringCall: required },
  stages: [defineTerminal({
    name: 'workerd:oauth-flight',
    services: service<FlightServices>(),
    request: {
      key: required<string>(),
      mode: required<string>(),
      useDetach: required<boolean>(),
    },
    response: {
      accessToken: required<string>(),
      refreshCalls: required<number>(),
      inFlightDuringCall: required<number>(),
    },
    execute: async (req, scope) => {
      let inFlightDuringCall = -1;
      const minted = await registry.runSingleFlight({
        key: req.key,
        signal: scope.signal,
        ...(req.useDetach ? { detach: fn => scope.detach(async () => { await fn(); }) } : {}),
        timeoutMs: 120,
        execute: async flightSignal => {
          inFlightDuringCall = registry.inFlightSize();
          const res = await scope.services.upstream.fetch(
            `https://upstream.internal/token?mode=${encodeURIComponent(req.mode)}`,
            { signal: flightSignal },
          );
          return await res.json() as { accessToken: string; refreshCalls: number };
        },
      });
      return {
        accessToken: minted.accessToken,
        refreshCalls: minted.refreshCalls,
        inFlightDuringCall,
      };
    },
  })],
}));

const requestBindings = new WeakMap<Request, { readonly id: string }>();
const bindingsApp = new Hono();
bindingsApp.get('/bindings', async c => {
  const delayMs = Number(c.req.query('delayMs') ?? '0');
  if (delayMs > 0) await delay(delayMs);
  const bound = requestBindings.get(c.req.raw);
  if (bound === undefined) return c.json({ error: 'missing bindings' }, 500);
  return c.json({ observedId: bound.id });
});

export const subjectWorker = {
  async fetch(req: Request, env: UpstreamEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/bindings') {
      const id = url.searchParams.get('id') ?? '';
      requestBindings.set(req, { id });
      return await bindingsApp.fetch(req, env, ctx);
    }

    if (url.pathname === '/oauth/size') {
      return Response.json({ inFlightSize: registry.inFlightSize() });
    }

    if (url.pathname === '/oauth/join') {
      const key = url.searchParams.get('key') ?? 'default';
      const mode = url.searchParams.get('mode') ?? 'slow';
      const useDetach = url.searchParams.get('detach') !== 'false';
      const abortAfterMs = Number(url.searchParams.get('abortAfterMs') ?? '0');

      const controller = new AbortController();
      if (abortAfterMs > 0) {
        setTimeout(() => controller.abort(new DOMException('Client cancelled', 'AbortError')), abortAfterMs);
      }
      const host = createHostScope({
        signal: controller.signal,
        waitUntil: promise => ctx.waitUntil(promise),
      });
      const call = host.run(flightEntry, { key, mode, useDetach }, { upstream: env.UPSTREAM });
      try {
        const result = await call;
        assert.equal(Object.isFrozen(result), true, 'expected assertions mode active inside workerd test');
        return Response.json({
          ...result,
          inFlightAfter: registry.inFlightSize(),
        });
      } catch (error) {
        if (error instanceof OAuthRefreshTimeoutError) {
          return Response.json({
            error: 'timeout',
            message: error.message,
            inFlightAfter: registry.inFlightSize(),
          }, { status: 504 });
        }
        if (controller.signal.aborted) {
          return Response.json({
            error: 'aborted',
            inFlightAfter: registry.inFlightSize(),
          }, { status: 499 });
        }
        return Response.json({
          error: 'unexpected',
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        }, { status: 500 });
      } finally {
        host.cancel(call);
        host.close();
      }
    }

    return new Response('not found', { status: 404 });
  },
};

// --- workerd test cases (runner worker invoking subject across distinct request IoContexts) ---
export const concurrentWaiterAbortAndJoin = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    const firstPromise = env.SUBJECT.fetch(
      'https://subject.internal/oauth/join?key=acct-1&mode=slow&abortAfterMs=15',
    );
    // Give Request A a brief head start so it opens the detached single-flight first.
    await delay(5);
    const secondPromise = env.SUBJECT.fetch(
      'https://subject.internal/oauth/join?key=acct-1&mode=slow',
    );

    const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);
    const firstBody = await firstRes.json() as { error?: string };
    const secondBody = await secondRes.json() as {
      accessToken?: string;
      refreshCalls?: number;
      inFlightDuringCall?: number;
      inFlightAfter?: number;
      error?: string;
      message?: string;
    };

    assert.equal(firstRes.status, 499, `expected first request abort, got ${JSON.stringify(firstBody)}`);
    assert.equal(firstBody.error, 'aborted');
    assert.equal(secondRes.status, 200, `expected sibling request to succeed, got ${JSON.stringify(secondBody)}`);
    assert.equal(secondBody.accessToken, 'tok_1');
    assert.equal(secondBody.refreshCalls, 1);
    assert.equal(secondBody.inFlightDuringCall, -1);

    const sizeRes = await env.SUBJECT.fetch('https://subject.internal/oauth/size');
    assert.deepEqual(await sizeRes.json(), { inFlightSize: 0 });
  },
};

export const hungRefreshTimeoutAndRecovery = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    const hungRes = await env.SUBJECT.fetch('https://subject.internal/oauth/join?key=acct-2&mode=hung');
    const hungBody = await hungRes.json() as { error?: string; inFlightAfter?: number };
    assert.equal(hungRes.status, 504, `expected timeout 504, got ${JSON.stringify(hungBody)}`);
    assert.equal(hungBody.error, 'timeout');
    assert.equal(hungBody.inFlightAfter, 0);

    const recoverRes = await env.SUBJECT.fetch('https://subject.internal/oauth/join?key=acct-2&mode=recover');
    const recoverBody = await recoverRes.json() as { accessToken?: string; inFlightAfter?: number };
    assert.equal(recoverRes.status, 200, `expected recovery 200, got ${JSON.stringify(recoverBody)}`);
    assert.ok(recoverBody.accessToken?.startsWith('recovered_'));
    assert.equal(recoverBody.inFlightAfter, 0);
  },
};

export const noDetachNeverPublishesFlight = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    const res = await env.SUBJECT.fetch('https://subject.internal/oauth/join?key=acct-3&mode=recover&detach=false');
    const body = await res.json() as { inFlightDuringCall?: number; inFlightAfter?: number };
    assert.equal(res.status, 200);
    assert.equal(body.inFlightDuringCall, 0);
    assert.equal(body.inFlightAfter, 0);
  },
};

export const perRequestWeakMapBindingsIsolation = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    const delays = [40, 10, 30, 5, 25, 15];
    const results = await Promise.all(delays.map(async (ms, index) => {
      const expected = `req-${index}`;
      const res = await env.SUBJECT.fetch(`https://subject.internal/bindings?id=${expected}&delayMs=${ms}`);
      assert.equal(res.status, 200);
      const body = await res.json() as { observedId: string };
      return { expected, observed: body.observedId };
    }));
    for (const { expected, observed } of results) {
      assert.equal(observed, expected);
    }
  },
};
