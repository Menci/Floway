import { describe, expect, test } from 'vitest';

import { CHATGPT_RESPONSES_LITE_HEADER } from '../../../src/constants.ts';
import { openAIResponsesCompactDial } from '../../../src/pipelines/chat/openai-responses-compact/stages/dial.ts';
import { chatgptFactsFor } from '../../../src/pipelines/common/facts.ts';
import { createAuthorizeAndRetryStage } from '../../../src/pipelines/common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../../src/pipelines/common/stages/authorize.ts';
import { stripHeaders } from '../../../src/pipelines/common/stages/strip-headers.ts';
import {
  CALLER_HEADERS,
  createChatGPTHarness,
  decodeBodyJson,
  decodeBodyText,
  DEFAULT_MODEL,
  DEFAULT_UPSTREAM,
  LITE_MODEL,
  runPipeline,
} from '../helpers.ts';
import { getHeader, type Fetcher, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, RESPONSE_CANARY_KEY } from '@floway-dev/test-utils';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const compactResult = { id: 'cmp', object: 'response.compaction', output: [] };

describe('ChatGPT openaiResponsesCompact pipeline', () => {
  test('retries a renewable 401 with identical Lite bytes, consumes payload before retry, and preserves canary', async () => {
    const harness = createChatGPTHarness();
    const sent: { bearer: string | null; body: string; session: string | null }[] = [];
    const fetcher: Fetcher = async (url, init) => {
      if (url.endsWith('/oauth/token')) {
        return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 });
      }
      expect(url).toBe('https://chatgpt.com/backend-api/codex/responses/compact');
      const headers = new Headers(init.headers);
      expect(headers.get('accept')).toBe('application/json');
      expect(headers.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
      sent.push({ bearer: headers.get('authorization'), session: headers.get('session-id'), body: decodeBodyText(init.body) });
      return sent.length === 1
        ? Response.json({ error: { code: 'token_expired', message: 'Expired' } }, { status: 401 })
        : Response.json(compactResult);
    };

    const canary = createResponseCanary(chatgptFactsFor<'openaiResponsesCompact'>());
    const wrapped = canary.space.compose('test.compact.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiResponsesCompact'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        [RESPONSE_CANARY_KEY]: optional<symbol>(),
      },
      stages: [
        stripHeaders,
        createAuthorizeStage<'openaiResponsesCompact'>(harness.service),
        openAIResponsesCompactDial,
        createAuthorizeAndRetryStage(harness.service),
        canary.inject,
      ],
      ending: httpTerminal,
    });

    const detached: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { detached.push(work); } });
    try {
      const call = host.run(asEntry(wrapped), {
        'http.headers': CALLER_HEADERS,
        upstream: DEFAULT_UPSTREAM,
        model: LITE_MODEL,
        payload: {
          model: 'published-model',
          input: [],
          instructions: 'Keep decisions.',
          store: true,
          prompt_cache_options: null,
          tools: [{ type: 'custom', name: 'compact_tool' }],
        } as UpstreamPayload<'openaiResponsesCompact'>,
      }, { services: createTestUpstreamServices(fetcher) });
      const answer = await call;
      assertResponseCanary(answer, canary.token);
      expect(answer.outcome).toEqual({ kind: 'result', result: compactResult });
      host.discard(call);
    } finally {
      host.close();
    }
    await Promise.all(detached);

    expect(sent.map(item => item.bearer)).toEqual(['Bearer access', 'Bearer new-access']);
    expect(sent[0]!.body).toBe(sent[1]!.body);
    expect(sent[0]!.session).toBe(sent[1]!.session);
    const parsed = JSON.parse(sent[1]!.body) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      model: LITE_MODEL.id,
      prompt_cache_options: null,
      parallel_tool_calls: false,
      reasoning: { context: 'all_turns' },
      input: [
        { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'compact_tool' }] }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Keep decisions.' }] },
      ],
    });
    expect(parsed).not.toHaveProperty('store');
    expect(parsed).not.toHaveProperty('stream');
    expect(parsed).not.toHaveProperty('instructions');
    expect(harness.state.accounts[0]).toMatchObject({ refresh_token: 'new-refresh', accessToken: { token: 'new-access' } });
  });

  test('Lite compact keeps caller additional_tools carrier and preserves non-JSON error status/headers', async () => {
    const harness = createChatGPTHarness();
    const opaque = { type: 'compaction', id: 'cmp_item', encrypted_content: 'opaque+encrypted==' };
    const carrier = { type: 'additional_tools' as const, role: 'developer' as const, id: 'at_caller', tools: [{ type: 'custom' as const, name: 'patch' }] };
    const user = { type: 'message' as const, role: 'user' as const, content: 'Continue' };
    let sentInput: unknown[] = [];

    const { answer, detached } = await runPipeline(
      harness.pipelines.openaiResponsesCompact,
      {
        'http.headers': CALLER_HEADERS,
        upstream: DEFAULT_UPSTREAM,
        model: LITE_MODEL,
        payload: { model: 'published-model', input: [carrier, user], instructions: 'Old instructions' },
      },
      async (_url, init) => {
        const body = decodeBodyJson(init.body);
        sentInput = body.input as unknown[];
        expect(sentInput).toContainEqual(carrier);
        expect(sentInput).toContainEqual(user);
        for (const field of ['stream', 'store', 'client_metadata', 'tool_choice']) expect(body).not.toHaveProperty(field);
        return Response.json({ ...compactResult, output: [...sentInput, opaque] });
      },
    );
    await Promise.all(detached);
    expect(answer.outcome).toEqual({ kind: 'result', result: { ...compactResult, output: [...sentInput, opaque] } });

    const failed = await runPipeline(
      harness.pipelines.openaiResponsesCompact,
      {
        'http.headers': CALLER_HEADERS,
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: { model: 'published-model', input: [] },
      },
      async () => new Response('compact failed', {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'content-type': 'text/plain', 'x-upstream-custom': 'retained' },
      }),
    );
    await Promise.all(failed.detached);
    expect(failed.answer.http).toMatchObject({ status: 429, statusText: 'Too Many Requests' });
    expect(getHeader(failed.answer.http!.headers, 'x-upstream-custom')).toBe('retained');
    expect(failed.answer.outcome).toMatchObject({ kind: 'error', source: 'upstream', error: { error: { message: 'compact failed' } } });
  });
});
