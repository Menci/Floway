import { test } from 'vitest';

import { buildMockUpstreamRecord, flushAsyncWork, requestAppWithWarmModels, setupAppTest } from '../../../test-utils/app.ts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { installDumpStubs } from '@floway-dev/gateway-dump/testing';
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const registerOpenAICompletionsUpstream = async (repo: Awaited<ReturnType<typeof setupAppTest>>['repo']): Promise<void> => {
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_completions',
    name: 'Passthrough Completions Provider',
    sortOrder: 100,
    config: {
      baseUrl: 'https://passthrough.example.com',
      apiKey: 'sk-passthrough',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'davinci-002',
      kind: 'generation',
      endpoints: { openaiCompletions: {} },
    }],
  });
};

const completionStream = (): Response => {
  const body = [
    'data: {"id":"cmpl_X","object":"text_completion","created":1,"model":"davinci-002","choices":[{"index":0,"text":"hello"}]}\n\n',
    'data: {"id":"cmpl_X","object":"text_completion","created":1,"model":"davinci-002","choices":[{"index":0,"text":" world","finish_reason":"stop"}]}\n\n',
    'data: {"id":"cmpl_X","object":"text_completion","created":1,"model":"davinci-002","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
};

test('/v1/completions streaming forwards usage chunk when the client opted in', async () => {
  const { apiKey, repo } = await setupAppTest();
  await registerOpenAICompletionsUpstream(repo);

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'passthrough.example.com' && url.pathname === '/completions') {
        return Promise.resolve(completionStream());
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({
          model: 'davinci-002',
          prompt: 'hello',
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
      assertEquals(response.status, 200);
      const text = await response.text();
      assertEquals(text.includes('"usage"'), true);
      assertEquals(text.includes('"prompt_tokens":4'), true);
      assertEquals(text.includes('[DONE]'), true);
    },
  );
});

// Dual-path coverage: usage + performance + dump recording must land
// equivalently on both the non-streaming JSON and the streaming SSE
// branches. The pipeline preserves client `stream` intent upstream rather than
// forcing `stream: true` as multi-protocol chat pipelines do, so the two paths
// exercise distinct outcome branches.
test.each(['read error', 'premature EOF', 'native error'] as const)('/v1/completions sends a data-only failure after partial output on %s', async mode => {
  const { apiKey, repo } = await setupAppTest();
  await registerOpenAICompletionsUpstream(repo);
  const partial = 'data: {"choices":[{"index":0,"text":"partial"}]}\n\n';
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  await withMockedFetch(
    () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
        controller.enqueue(new TextEncoder().encode(partial));
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'davinci-002', prompt: 'hello', stream: true }),
      });
      assertEquals(response.status, 200);
      const reader = response.body!.getReader();
      const decode = new TextDecoder();
      const firstChunk = decode.decode((await reader.read()).value);
      assertEquals(firstChunk.startsWith('data: ') && firstChunk.endsWith('\n\n'), true);
      const parsedPartial = JSON.parse(firstChunk.slice('data: '.length)) as {
        id: string;
        choices: Array<{ index: number; text: string }>;
      };
      assertEquals(/^cmpl-[0-9a-f]{32}$/.test(parsedPartial.id), true);
      assertEquals(parsedPartial.choices, [{ index: 0, text: 'partial' }]);
      const message = 'upstream completion read failed';
      const native = `data: ${JSON.stringify({ error: { code: 'vendor_failure', message } })}\n\n`;
      if (mode === 'read error') upstream.error(new Error(message));
      else if (mode === 'premature EOF') upstream.close();
      else upstream.enqueue(new TextEncoder().encode(native));
      const failure = decode.decode((await reader.read()).value);
      assertEquals(failure.startsWith('data: {"error":'), true);
      if (mode !== 'premature EOF') assertEquals(JSON.parse(failure.slice('data: '.length)).error.message, message);
      if (mode === 'native error') assertEquals(failure, native);
      assertEquals((await reader.read()).done, true);
    },
  );
  await flushAsyncWork();
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.errorsNoOutput, 1);
});

test('/v1/completions non-streaming records usage row, performance neutral row (text_completion operation, no TTFT/TPOT), and a bytes-body dump record', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  await registerOpenAICompletionsUpstream(repo);
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
  let stampedId = '';

  await withMockedFetch(
    () => Promise.resolve(jsonResponse({
      id: 'cmpl_x',
      object: 'text_completion',
      created: 1,
      model: 'davinci-002',
      choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
    })),
    async () => {
      const response = await requestAppWithWarmModels('/v1/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'davinci-002', prompt: 'hello' }),
      });
      assertEquals(response.status, 200);
      const body = await response.json() as { id: string };
      assertEquals(/^cmpl-[0-9a-f]{32}$/.test(body.id), true);
      assertEquals(body.id !== 'cmpl_x', true);
      stampedId = body.id;
    },
  );

  await flushAsyncWork();

  const usage = await repo.usage.listAll();
  assertEquals(usage.length, 1);
  assertEquals(usage[0]?.model, 'davinci-002');
  assertEquals(tokenCountsFromUsage(usage[0]!), { input: 7, output: 2 });

  const performance = await repo.performance.listAll();
  assertEquals(performance.length, 1);
  assertEquals(performance[0]?.model, 'davinci-002');
  assertEquals(performance[0]?.requests, 1);
  assertEquals(performance[0]?.errorsNoOutput, 0);

  assertEquals(dumpStubs.stored.length, 1);
  const dump = dumpStubs.stored[0]!.record;
  assertEquals(dump.meta.path, '/v1/completions');
  assertEquals(dump.meta.status, 200);
  assertEquals(dump.meta.model, 'davinci-002');
  assertEquals(dump.meta.inputTokens, 7);
  assertEquals(dump.meta.outputTokens, 2);
  // Non-streaming: the upstream sent a one-shot JSON, so the dump
  // captures the bytes (not a frame log).
  assertEquals(dump.response.body.type, 'bytes');
  if (dump.response.body.type === 'bytes') {
    const dumped = JSON.parse(new TextDecoder().decode(dump.response.body.body)) as { id: string };
    assertEquals(dumped.id, stampedId);
  }
});

test('/v1/completions streaming strips the unrequested usage chunk yet records usage and a frame-log dump', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  await registerOpenAICompletionsUpstream(repo);
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
  let streamStampedId = '';

  await withMockedFetch(
    () => Promise.resolve(completionStream()),
    async () => {
      const response = await requestAppWithWarmModels('/v1/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
        body: JSON.stringify({ model: 'davinci-002', prompt: 'hello', stream: true }),
      });
      assertEquals(response.status, 200);
      const text = await response.text();
      assertEquals(text.includes('"usage"'), false);
      assertEquals(text.includes('world'), true);
      assertEquals(text.includes('[DONE]'), true);
      const chunkIds = text
        .split('\n\n')
        .filter(block => block.startsWith('data: ') && block !== 'data: [DONE]')
        .map(block => (JSON.parse(block.slice('data: '.length)) as { id: string }).id);
      assertEquals(chunkIds.length, 2);
      assertEquals(/^cmpl-[0-9a-f]{32}$/.test(chunkIds[0]!), true);
      assertEquals(chunkIds[0] !== 'cmpl_X', true);
      assertEquals(new Set(chunkIds).size, 1);
      streamStampedId = chunkIds[0]!;
    },
  );

  await flushAsyncWork();

  const usage = await repo.usage.listAll();
  assertEquals(usage.length, 1);
  assertEquals(tokenCountsFromUsage(usage[0]!), { input: 4, output: 2 });

  const performance = await repo.performance.listAll();
  assertEquals(performance.length, 1);
  assertEquals(performance[0]?.requests, 1);
  assertEquals(performance[0]?.errorsNoOutput, 0);

  assertEquals(dumpStubs.stored.length, 1);
  const dump = dumpStubs.stored[0]!.record;
  assertEquals(dump.meta.path, '/v1/completions');
  assertEquals(dump.meta.status, 200);
  assertEquals(dump.meta.model, 'davinci-002');
  assertEquals(dump.meta.inputTokens, 4);
  assertEquals(dump.meta.outputTokens, 2);
  // Streaming: dump stores the protocol frames the gateway saw from
  // upstream BEFORE transformFrame ran. The fixture stream emits two
  // content events, one usage-only event (which the client did not opt
  // into and so it was stripped from the forwarded stream), and a done
  // terminator.
  assertEquals(dump.response.body.type, 'stream');
  if (dump.response.body.type === 'stream') {
    const frames = dump.response.body.events.map(e => e.frame);
    // Upstream's usage chunk is preserved in the dump even though it was
    // stripped from the client-facing stream.
    const usageFrame = frames[2];
    if (usageFrame?.type === 'event') {
      const event = usageFrame.event as { id: string; choices: unknown[]; usage: { prompt_tokens: number } };
      assertEquals(event.usage.prompt_tokens, 4);
      assertEquals(event.id, streamStampedId);
    } else throw new Error('expected the usage event frame');
  }
});
