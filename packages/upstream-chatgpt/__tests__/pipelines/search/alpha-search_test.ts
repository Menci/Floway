import { describe, expect, test } from 'vitest';

import { chatgptFactsFor } from '../../../src/pipelines/common/facts.ts';
import { createAuthorizeAndRetryStage } from '../../../src/pipelines/common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../../src/pipelines/common/stages/authorize.ts';
import { stripHeaders } from '../../../src/pipelines/common/stages/strip-headers.ts';
import { alphaSearchDial } from '../../../src/pipelines/search/alpha-search/stages/dial.ts';
import {
  CALLER_HEADERS,
  createChatGPTHarness,
  decodeBodyJson,
  DEFAULT_MODEL,
  DEFAULT_UPSTREAM,
  runPipeline,
} from '../helpers.ts';
import type { Fetcher, HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, RESPONSE_CANARY_KEY } from '@floway-dev/test-utils';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

describe('ChatGPT alphaSearch pipeline', () => {
  test('preserves a 429 JSON error, upstream headers, and detached quota snapshot', async () => {
    const harness = createChatGPTHarness();
    const { answer, detached } = await runPipeline(
      harness.pipelines.alphaSearch,
      {
        'http.headers': CALLER_HEADERS,
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: { id: ' search ', query: 'hello' },
      },
      async (url, init) => {
        expect(url).toBe('https://chatgpt.com/backend-api/codex/alpha/search');
        expect(decodeBodyJson(init.body)).toMatchObject({ model: DEFAULT_MODEL.id, id: 'search', query: 'hello' });
        expect(new Headers(init.headers).get('session-id')).toBe('search');
        return Response.json({ detail: 'Too many calls' }, { status: 429, headers: { 'x-codex-primary-used-percent': '45' } });
      },
    );
    await Promise.all(detached);
    expect(answer).toEqual({
      http: {
        status: 429,
        statusText: '',
        body: null,
        headers: expect.arrayContaining([['x-codex-primary-used-percent', '45']]),
        startedAt: expect.any(Number),
      },
      outcome: { kind: 'error', source: 'upstream', error: { detail: 'Too many calls' } },
    });
    expect(harness.state.accounts[0]!.quotaSnapshot).toMatchObject({ unknown: { data: { primary_used_percent: 45 } } });
  });

  test('delivers raw bytes, preserves response canary, and forwards original quota error to waitUntil', async () => {
    const harness = createChatGPTHarness();
    const failure = new Error('quota storage unavailable');
    const failingService = {
      ...harness.service,
      observeQuota: async () => { throw failure; },
    };
    const transport: Fetcher = async (url, init) => {
      expect(url).toBe('https://chatgpt.com/backend-api/codex/alpha/search');
      expect(Object.fromEntries(new Headers(init.headers))).toMatchObject({
        authorization: 'Bearer access',
        'chatgpt-account-id': 'account',
        'session-id': 'search-session',
        'x-codex-turn-metadata': '{"turn_id":"caller-turn","session_id":"socket-session"}',
      });
      expect(decodeBodyJson(init.body)).toEqual({
        model: DEFAULT_MODEL.id,
        id: 'search-session',
        commands: { search_query: [{ q: 'Floway' }] },
      });
      return new Response('search-result');
    };

    const canary = createResponseCanary(chatgptFactsFor<'alphaSearch'>());
    const wrapped = canary.space.compose('test.alphaSearch.canary', {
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
        stripHeaders,
        createAuthorizeStage<'alphaSearch'>(failingService),
        alphaSearchDial,
        createAuthorizeAndRetryStage(failingService),
        canary.inject,
      ],
      ending: httpTerminal,
    });

    const observed: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { observed.push(work.catch((cause: unknown) => cause)); },
    });
    try {
      const call = host.run(asEntry(wrapped), {
        'http.headers': CALLER_HEADERS,
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: { id: 'search-session', commands: { search_query: [{ q: 'Floway' }] } },
      }, { services: createTestUpstreamServices(transport) });
      const answer = await call;
      assertResponseCanary(answer, canary.token);
      expect(answer.outcome).toEqual({ kind: 'result', result: new TextEncoder().encode('search-result') });
      host.discard(call);
    } finally {
      host.close();
    }
    expect(await Promise.all(observed)).toEqual([failure]);
  });
});
