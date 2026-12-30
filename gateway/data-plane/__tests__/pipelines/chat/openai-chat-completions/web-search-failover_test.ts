import { expect, test } from 'vitest';

import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv, makeTestApiKey, makeTestCustomUpstreamConfig } from '../../common/test-fixtures.ts';
import { invokeHttpEntry, makeFunctionCallTurnEvents, makeSimpleResponseEvents, seedUpstreamModel } from '../openai-responses/fixtures.ts';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

test.each(['planning', 'answer', 'both', 'abort'])('Chat search limits candidate retries on %s failure', async failure => {
  const env = createTestPipelineEnv({ auth: { apiKey: makeTestApiKey({ dumpRetentionSeconds: 3600 }) } });
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  for (const upstreamId of ['first', 'second']) {
    await seedUpstreamModel(env.repo, {
      upstreamId,
      config: makeTestCustomUpstreamConfig({ baseUrl: `https://${upstreamId}.test` }),
      model: { options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) },
    });
  }

  const controller = new AbortController();
  const error = { error: { type: 'rate_limit_error', message: 'Try later' } };
  const calls: string[] = [];
  const searches: unknown[] = [];
  const { response, bodyText } = await withMockedFetch(async request => {
    if (request.url === 'https://api.tavily.com/search') {
      searches.push(await request.json());
      if (failure === 'abort') controller.abort();
      return Response.json({ results: [{ title: 'Guide', url: 'https://example.test/', content: 'Visit Taipei' }] });
    }
    const { hostname } = new URL(request.url);
    const payload = await request.json() as CanonicalOpenAIResponsesPayload;
    const output = payload.input.find(item => item.type === 'function_call_output');
    const phase = output ? 'answer' : 'planning';
    calls.push(`${hostname} ${phase}`);
    if (failure === 'both' && hostname === 'first.test') {
      return Response.json({ error: { type: 'rate_limit_error', message: 'First candidate' } }, { status: 429, headers: { 'retry-after': '1' } });
    }
    if ((hostname === 'first.test' && phase === failure) || (failure === 'both' && output)) {
      return Response.json(error, { status: 429, headers: { 'retry-after': '17' } });
    }
    const events = output
      ? makeSimpleResponseEvents({ text: 'done' })
      : makeFunctionCallTurnEvents({
          model: 'gpt-test', name: payload.tools!.find(tool => tool.type === 'function')!.name,
          callId: 'call_1', itemId: 'fc_1', argumentsJson: '{"query":"guide"}',
        });
    return sseResponse(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path: '/v1/chat/completions', signal: controller.signal,
    body: { model: 'gpt-test', messages: [{ role: 'user', content: 'Find a guide' }], web_search_options: {} },
  }));

  expect(searches, bodyText).toMatchObject([{ query: 'guide' }]);
  expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ backend: 'tavily', action: 'search', requests: 1 }]);
  if (failure === 'abort') {
    expect(response.status).toBe(499);
    expect(calls).toEqual(['first.test planning']);
    return;
  }
  const record = env.dumpStubs.stored[0]!.record;
  expect(record.meta.targetApi).toBe('openaiResponses');
  if (failure === 'planning') {
    expect(calls).toEqual(['first.test planning', 'second.test planning', 'second.test answer']);
    expect(response.status, bodyText).toBe(200);
    expect(JSON.parse(bodyText)).toMatchObject({ choices: [{ message: { content: 'done' } }] });
  } else {
    expect(calls).toEqual(failure === 'both'
      ? ['first.test planning', 'second.test planning', 'second.test answer']
      : ['first.test planning', 'first.test answer']);
    expect(response.status, bodyText).toBe(429);
    expect(response.headers.get('retry-after')).toBe('17');
    expect(JSON.parse(bodyText)).toEqual(error);
    expect(record.response.upstream?.status).toBe(429);
  }
});
