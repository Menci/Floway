import { expect, test, vi } from 'vitest';

import { buildMockUpstreamRecord, flushAsyncWork, requestAppWithWarmModels, setupAppTest } from '../../test-utils/app.ts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { installDumpStubs } from '@floway-dev/gateway-dump/testing';
import type { Repo } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { encodeBase64 } from '@floway-dev/json-shared';
import { getFileStore } from '@floway-dev/platform';
import { modelPricing, type ModelPricing, tokenPricingEntry } from '@floway-dev/pricing';
import { assertEquals, assertExists, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { DecisionTarget } from '@floway-dev/upstream-shared';

const saveDecisionUpstream = async (
  repo: Repo,
  target: DecisionTarget,
  pricing?: ModelPricing,
): Promise<void> => {
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_decision',
    name: 'Decision Provider',
    config: {
      baseUrl: 'https://decision.example.com',
      apiKey: 'sk-decision',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'raw-decision',
      publicModelId: 'public-decision',
      kind: 'decision',
      endpoints: { decision: {} },
      decisionTarget: target,
      ...(pricing === undefined ? {} : { pricing }),
    }],
  });
};

const requestHeaders = (apiKey: string) => ({
  'content-type': 'application/json',
  'x-api-key': apiKey,
});

const choiceRequest = {
  model: 'public-decision',
  state: 'The API returns 500 on every call.',
  questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', engineering: 'Bugs' } } },
};

test('/v1/systemone forwards a System One request and records input tokens', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' }, { entries: [{ rates: { input_tokens: '0.000042' } }] });

  let upstreamRequest: Request | undefined;
  await withMockedFetch(
    async request => {
      upstreamRequest = request;
      return jsonResponse({
        model: 'microsoft-decision-1',
        answers: { team: { type: 'choice', choice: 'engineering', confidence: 0.9997532109087481, probabilities: { billing: 0.00012339454562592273, engineering: 0.9998766054543741 } } },
        usage: { input_tokens: 56, output_tokens: 1 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify(choiceRequest),
      });
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        model: 'microsoft-decision-1',
        answers: { team: { type: 'choice', choice: 'engineering', confidence: 0.9997532109087481, probabilities: { billing: 0.00012339454562592273, engineering: 0.9998766054543741 } } },
        usage: { input_tokens: 56, output_tokens: 1 },
      });
    },
  );

  assertExists(upstreamRequest);
  assertEquals(new URL(upstreamRequest.url).pathname, '/v1/systemone');
  assertEquals(await upstreamRequest.clone().json(), { ...choiceRequest, model: 'raw-decision' });

  await flushAsyncWork();
  const usage = await repo.usage.listAll();
  assertEquals(usage.length, 1);
  assertEquals(usage[0].requests, 1);
  // Output tokens are free, so only the input quantity carries a rate.
  assertEquals(usage[0].metrics, [{ metric: 'input_tokens', quantity: '56', unitPrice: '0.000042' }]);
  const performance = await repo.performance.listAll();
  assertEquals(performance[0]?.operation, 'decision');
  assertEquals(performance[0]?.requests, 1);
});

test('/v1/decisions accepts the OpenAI shape and translates to a System One target', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' });

  let upstreamRequest: Request | undefined;
  await withMockedFetch(
    async request => {
      upstreamRequest = request;
      return jsonResponse({
        model: 'microsoft-decision-1',
        answers: { team: { type: 'choice', choice: 'engineering', confidence: 0.99, probabilities: { billing: 0.01, engineering: 0.99 } } },
        usage: { input_tokens: 40, output_tokens: 1 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500 on every call.',
          questions: [{
            type: 'choice',
            name: 'team',
            instructions: 'Which team?',
            choices: [{ value: 'billing', description: 'Charges' }, { value: 'engineering', description: 'Bugs' }],
          }],
        }),
      });
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        model: 'microsoft-decision-1',
        answers: [{
          type: 'choice',
          name: 'team',
          choice: 'engineering',
          confidence: 0.99,
          probabilities: [{ value: 'billing', probability: 0.01 }, { value: 'engineering', probability: 0.99 }],
        }],
        usage: { input_tokens: 40, output_tokens: 1 },
      });
    },
  );

  assertExists(upstreamRequest);
  assertEquals(new URL(upstreamRequest.url).pathname, '/v1/systemone');
  assertEquals(await upstreamRequest.clone().json(), {
    model: 'raw-decision',
    state: 'The API returns 500 on every call.',
    questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', engineering: 'Bugs' } } },
  });
});

test('/v1/decisions surfaces a cross-dialect upstream body it cannot parse', async () => {
  const { apiKey, repo } = await setupAppTest();
  // The client speaks OpenAI Decisions; the target speaks System One, so the
  // upstream body must be translated — an unparseable one cannot be forwarded.
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' });

  await withMockedFetch(
    () => new Response('upstream is unavailable', { status: 200, headers: { 'content-type': 'text/plain' } }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500.',
          questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
        }),
      });
      assertEquals(response.status, 502);
      expect(await response.json()).toMatchObject({
        error: {
          type: 'internal_error',
          message: 'Decision response body must be valid JSON',
          provider_specific_fields: {
            name: 'UpstreamContractError',
            stack: expect.any(String),
          },
        },
      });
    },
  );

  await flushAsyncWork();
  assertEquals(await repo.usage.listAll(), []);
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.errorsNoOutput, 1);
});

test('/v1/decisions splits cached input tokens and selects long-context pricing on total input', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
  await saveDecisionUpstream(
    repo,
    { protocol: 'openai-decisions' },
    modelPricing(
      tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125' }),
      tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    ),
  );

  const usages = [
    // Exact boundary: total = 272000 stays on Base rates.
    { input_tokens: 272000, input_tokens_details: { cached_tokens: 200000, cache_write_tokens: 50000 }, output_tokens: 0 },
    // One token past boundary: bare input (22001) is below 272000, but total
    // prompt (272001) enters the long-context band.
    { input_tokens: 272001, input_tokens_details: { cached_tokens: 200000, cache_write_tokens: 50000 }, output_tokens: 0 },
  ];
  for (const usage of usages) {
    await withMockedFetch(
      async () => jsonResponse({
        model: 'gpt-6-luna',
        answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
        usage,
      }),
      async () => {
        const response = await requestAppWithWarmModels('/v1/decisions', {
          method: 'POST',
          headers: requestHeaders(apiKey.key),
          body: JSON.stringify({
            model: 'public-decision',
            input: 'The API returns 500.',
            questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
          }),
        });
        assertEquals(response.status, 200);
      },
    );
  }

  await flushAsyncWork();
  const records = await repo.usage.listAll();
  assertEquals(records.length, 2);
  const base = records.find(record => Object.keys(record.pricingSelector).length === 0)!;
  const longContext = records.find(record => Object.keys(record.pricingSelector).length > 0)!;
  assertEquals(base.metrics, [
    { metric: 'input_tokens', quantity: '22000', unitPrice: '0.0000001' },
    { metric: 'input_cache_read_tokens', quantity: '200000', unitPrice: '0.00000001' },
    { metric: 'input_cache_write_tokens', quantity: '50000', unitPrice: '0.000000125' },
  ]);
  assertEquals(longContext.pricingSelector, { inputTokens: { operator: 'gt', value: 272000 } });
  assertEquals(longContext.metrics, [
    { metric: 'input_tokens', quantity: '22001', unitPrice: '0.0000002' },
    { metric: 'input_cache_read_tokens', quantity: '200000', unitPrice: '0.00000002' },
    { metric: 'input_cache_write_tokens', quantity: '50000', unitPrice: '0.00000025' },
  ]);
  assertEquals(dumpStubs.stored.map(entry => ({
    inputTokens: entry.record.meta.inputTokens,
    outputTokens: entry.record.meta.outputTokens,
  })), [
    { inputTokens: 272000, outputTokens: null },
    { inputTokens: 272001, outputTokens: null },
  ]);
});

test('/v1/decisions rejects upstream usage whose cache counts exceed input_tokens', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'openai-decisions' });

  await withMockedFetch(
    async () => jsonResponse({
      model: 'gpt-6-luna',
      answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
      usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80, cache_write_tokens: 30 }, output_tokens: 0 },
    }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500.',
          questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
        }),
      });
      assertEquals(response.status, 502);
      expect(await response.json()).toMatchObject({
        error: {
          type: 'internal_error',
          provider_specific_fields: {
            name: 'UpstreamContractError',
            stack: expect.any(String),
          },
        },
      });
    },
  );

  await flushAsyncWork();
  assertEquals(await repo.usage.listAll(), []);
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.errorsNoOutput, 1);
});

test('/v1/systemone bills valid 2xx canonical usage and returns flat internal_error 502 on cross-dialect refusal render failure', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'openai-decisions' });

  await withMockedFetch(
    () => jsonResponse({
      model: 'raw-decision',
      answers: [{ type: 'refusal', name: 'flag' }],
      usage: { input_tokens: 33, output_tokens: 1 },
    }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          state: 'blocked content',
          questions: { flag: { type: 'noul', instructions: 'check?' } },
        }),
      });
      assertEquals(response.status, 502);
      const body = await response.json() as { error: Record<string, unknown> };
      expect(body).toMatchObject({
        error: {
          type: 'internal_error',
          name: 'UpstreamContractError',
          message: expect.stringContaining('System One cannot express'),
          cause: expect.objectContaining({
            name: 'Error',
            message: expect.stringContaining('System One cannot express'),
          }),
        },
      });
      assertEquals('provider_specific_fields' in body.error, false);
    },
  );

  await flushAsyncWork();
  const usage = await repo.usage.listAll();
  assertEquals(usage.length, 1);
  assertEquals(usage[0].requests, 1);
  assertEquals(usage[0].metrics, [{ metric: 'input_tokens', quantity: '33', unitPrice: null }]);
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.requests, 1);
  assertEquals(performance.errorsNoOutput, 0);
});

test('/v1/decisions and /v1/systemone format transport panic 502 with their respective error envelopes', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'openai-decisions' });

  await withMockedFetch(
    () => {
      throw new TypeError('connection refused');
    },
    async () => {
      const openaiRes = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500.',
          questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
        }),
      });
      assertEquals(openaiRes.status, 502);
      const openaiBody = await openaiRes.json() as { error: Record<string, unknown> };
      expect(openaiBody).toMatchObject({
        error: {
          type: 'internal_error',
          message: expect.stringContaining('connection refused'),
          provider_specific_fields: {
            name: 'HttpTransportError',
          },
        },
      });
      assertEquals('name' in openaiBody.error, false);

      const s1Res = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify(choiceRequest),
      });
      assertEquals(s1Res.status, 502);
      const s1Body = await s1Res.json() as { error: Record<string, unknown> };
      expect(s1Body).toMatchObject({
        error: {
          type: 'internal_error',
          name: 'HttpTransportError',
          message: expect.stringContaining('connection refused'),
        },
      });
      assertEquals('provider_specific_fields' in s1Body.error, false);
    },
  );
});

test('/v1/decisions rejects System One-incompatible requests without dispatch and routes to an OpenAI candidate when available', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' });

  const imageUrlBody = JSON.stringify({
    model: 'public-decision',
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/photo.png' }] }],
    questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
  });

  let fetchCalls = 0;
  await withMockedFetch(
    () => {
      fetchCalls++;
      return jsonResponse({});
    },
    async () => {
      const rejected = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: imageUrlBody,
      });
      assertEquals(rejected.status, 400);
      assertEquals(await rejected.json(), {
        error: {
          message: 'Model public-decision does not support this decision request: image 0 must be a base64 data URL to reach a System One target.',
          type: 'invalid_request_error',
        },
      });
    },
  );
  assertEquals(fetchCalls, 0);

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_decision_openai',
    name: 'OpenAI Decision Provider',
    sortOrder: 2,
    config: {
      baseUrl: 'https://openai-decision.example.com',
      apiKey: 'sk-oai-decision',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'raw-oai-decision',
      publicModelId: 'public-decision',
      kind: 'decision',
      endpoints: { decision: {} },
      decisionTarget: { protocol: 'openai-decisions' },
    }],
  });

  const dialedUrls: string[] = [];
  await withMockedFetch(
    request => {
      dialedUrls.push(request.url);
      return jsonResponse({
        model: 'gpt-6-luna',
        answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
        usage: { input_tokens: 12, output_tokens: 0 },
      });
    },
    async () => {
      const ok = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: imageUrlBody,
      });
      assertEquals(ok.status, 200);
      assertEquals(await ok.json(), {
        model: 'gpt-6-luna',
        answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
        usage: { input_tokens: 12, output_tokens: 0 },
      });
    },
  );
  assertEquals(dialedUrls, ['https://openai-decision.example.com/v1/decisions']);
});

test('/v1beta/decisions accepts the Gemini shape and translates to a System One target', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' });

  let upstreamRequest: Request | undefined;
  await withMockedFetch(
    async request => {
      upstreamRequest = request;
      return jsonResponse({
        model: 'microsoft-decision-1',
        answers: { team: { type: 'choice', choice: 'engineering', confidence: 0.99, probabilities: { billing: 0.01, engineering: 0.99 } } },
        usage: { input_tokens: 40, output_tokens: 1 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1beta/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500 on every call.',
          questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', engineering: 'Bugs' } } },
        }),
      });
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        answers: { team: { type: 'choice', choice: 'engineering', confidence: 0.99, probabilities: { billing: 0.01, engineering: 0.99 } } },
        usage: { total_input_tokens: 40, total_output_tokens: 1 },
      });
    },
  );

  assertExists(upstreamRequest);
  assertEquals(new URL(upstreamRequest.url).pathname, '/v1/systemone');
  assertEquals(await upstreamRequest.clone().json(), {
    model: 'raw-decision',
    state: 'The API returns 500 on every call.',
    questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', engineering: 'Bugs' } } },
  });
});

test('every decision route wraps a non-JSON upstream error in its own envelope', async () => {
  const { apiKey, repo } = await setupAppTest();
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' });

  await withMockedFetch(
    () => new Response('  <html>bad gateway</html>  ', { status: 502, headers: { 'content-type': 'text/html' } }),
    async () => {
      const openai = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500.',
          questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
        }),
      });
      assertEquals(openai.status, 502);
      assertEquals(await openai.json(), { error: { message: '<html>bad gateway</html>', type: 'api_error' } });

      const systemOne = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify(choiceRequest),
      });
      assertEquals(systemOne.status, 502);
      assertEquals(await systemOne.json(), { error: { message: '<html>bad gateway</html>', type: 'api_error' } });

      const gemini = await requestAppWithWarmModels('/v1beta/decisions', {
        method: 'POST',
        headers: requestHeaders(apiKey.key),
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500.',
          questions: { is_bug: { type: 'noul', instructions: 'Is this a bug?' } },
        }),
      });
      assertEquals(gemini.status, 502);
      assertEquals(await gemini.json(), { error: { code: 502, message: '<html>bad gateway</html>', status: 'UNAVAILABLE' } });
    },
  );
});

const buildMultipartBody = (boundary: string, parts: readonly {
  name: string;
  filename?: string;
  contentType?: string;
  body: string | Uint8Array;
}[]): Uint8Array<ArrayBuffer> => {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    const disposition = part.filename === undefined
      ? `name="${part.name}"`
      : `name="${part.name}"; filename="${part.filename}"`;
    const contentTypeHeader = part.contentType === undefined ? '' : `Content-Type: ${part.contentType}\r\n`;
    const headers = `--${boundary}\r\nContent-Disposition: form-data; ${disposition}\r\n${contentTypeHeader}\r\n`;
    chunks.push(encoder.encode(headers));
    chunks.push(typeof part.body === 'string' ? encoder.encode(part.body) : part.body);
    chunks.push(encoder.encode('\r\n'));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

test('/v1/systemone accepts multipart/form-data requests for same-dialect and cross-dialect targets and rejects invalid multipart', async () => {
  const { apiKey, repo } = await setupAppTest();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00]);
  const pngB64 = encodeBase64(pngBytes);
  const boundary = 's1boundary';
  const multipartBody = buildMultipartBody(boundary, [
    {
      name: 'request',
      contentType: 'application/json',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'Inspect photo: <image:door>',
        assets: { '<image:door>': { type: 'image', part: 'asset-0' } },
        questions: { damaged: { type: 'noul', instructions: 'Is it damaged?' } },
      }),
    },
    {
      name: 'asset-0',
      filename: 'asset-0',
      contentType: 'image/png',
      body: pngBytes,
    },
  ]);

  // 1. Same-dialect System One target receives normalized JSON with base64 asset bytes.
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' }, { entries: [{ rates: { input_tokens: '0.000042' } }] });
  let seenSystemOneBody: Record<string, unknown> | undefined;
  await withMockedFetch(
    async request => {
      seenSystemOneBody = (await request.json()) as Record<string, unknown>;
      return jsonResponse({
        model: 'microsoft-decision-1.1',
        answers: { damaged: { type: 'noul', noul: 0.9 } },
        usage: { input_tokens: 320, output_tokens: 1 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-api-key': apiKey.key,
        },
        body: multipartBody,
      });
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        model: 'microsoft-decision-1.1',
        answers: { damaged: { type: 'noul', noul: 0.9 } },
        usage: { input_tokens: 320, output_tokens: 1 },
      });
    },
  );
  assertEquals(seenSystemOneBody, {
    model: 'raw-decision',
    state: 'Inspect photo: <image:door>',
    assets: { '<image:door>': { type: 'image', format: 'png', data_base64: pngB64 } },
    questions: { damaged: { type: 'noul', instructions: 'Is it damaged?' } },
  });

  // 2. Cross-dialect OpenAI Decisions target receives the image as an inline data URL.
  await saveDecisionUpstream(repo, { protocol: 'openai-decisions' });
  let seenOpenAIBody: Record<string, unknown> | undefined;
  await withMockedFetch(
    async request => {
      seenOpenAIBody = (await request.json()) as Record<string, unknown>;
      return jsonResponse({
        model: 'gpt-6-luna',
        answers: [{ type: 'predicate', name: 'damaged', probability: 0.85 }],
        usage: { input_tokens: 280, output_tokens: 0 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-api-key': apiKey.key,
        },
        body: multipartBody,
      });
      assertEquals(response.status, 200);
      assertEquals(await response.json(), {
        model: 'gpt-6-luna',
        answers: { damaged: { type: 'noul', noul: 0.85 } },
        usage: { input_tokens: 280, output_tokens: 0 },
      });
    },
  );
  assertEquals(seenOpenAIBody, {
    model: 'raw-decision',
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: 'Inspect photo: ' },
        { type: 'input_image', image_url: `data:image/png;base64,${pngB64}` },
      ],
    }],
    questions: [{ type: 'predicate', name: 'damaged', instructions: 'Is it damaged?' }],
  });

  // 3. Invalid multipart on /v1/systemone and multipart on JSON-only /v1/decisions both reject with 400 without dispatching.
  let dispatched = false;
  await withMockedFetch(
    () => {
      dispatched = true;
      throw new Error('must not dispatch');
    },
    async () => {
      const badMultipart = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: {
          'content-type': 'multipart/form-data; boundary=missing',
          'x-api-key': apiKey.key,
        },
        body: 'not-multipart',
      });
      assertEquals(badMultipart.status, 400);

      const nonSystemOneMultipart = await requestAppWithWarmModels('/v1/decisions', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-api-key': apiKey.key,
        },
        body: multipartBody,
      });
      assertEquals(nonSystemOneMultipart.status, 400);
    },
  );
  assertEquals(dispatched, false);
});

test('/v1/systemone offloads >= 4 MiB multipart images and streams base64 JSON across System One, OpenAI, and Gemini targets', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: true });

  const pngBytes = new Uint8Array(2_200_000);
  pngBytes.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  for (let i = 8; i < pngBytes.byteLength; i += 1) pngBytes[i] = (i * 13 + 3) & 0xff;

  const jpegBytes = new Uint8Array(2_100_000);
  jpegBytes.set([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
  for (let i = 6; i < jpegBytes.byteLength; i += 1) jpegBytes[i] = (i * 29 + 7) & 0xff;

  const pngB64 = encodeBase64(pngBytes);
  const jpegB64 = encodeBase64(jpegBytes);
  const boundary = 's1-large-boundary';
  const multipartBody = buildMultipartBody(boundary, [
    {
      name: 'request',
      contentType: 'application/json',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'Compare <image:a> and <image:b>',
        assets: {
          '<image:a>': { type: 'image', part: 'asset-a' },
          '<image:b>': { type: 'image', part: 'asset-b' },
        },
        questions: { match: { type: 'noul', instructions: 'Do they match?' } },
      }),
    },
    {
      name: 'asset-a',
      filename: 'a.png',
      contentType: 'image/png',
      body: pngBytes,
    },
    // Raw binary JPEG without filename or Content-Type.
    {
      name: 'asset-b',
      body: jpegBytes,
    },
  ]);

  const fileStore = getFileStore();
  const putStreamSpy = vi.spyOn(fileStore, 'putStream');
  const getSpy = vi.spyOn(fileStore, 'get');
  const deleteKeysSpy = vi.spyOn(fileStore, 'deleteKeys');

  // 1. Same-dialect System One target.
  await saveDecisionUpstream(repo, { protocol: 'typesafe-systemone' });
  let seenSystemOne: Record<string, unknown> | undefined;
  await withMockedFetch(
    async request => {
      seenSystemOne = (await request.json()) as Record<string, unknown>;
      return jsonResponse({
        model: 'microsoft-decision-1.1',
        answers: { match: { type: 'noul', noul: 0.9 } },
        usage: { input_tokens: 500, output_tokens: 1 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-api-key': apiKey.key,
        },
        body: multipartBody,
      });
      assertEquals(response.status, 200);
    },
  );
  await flushAsyncWork();
  assertEquals(seenSystemOne, {
    model: 'raw-decision',
    state: 'Compare <image:a> and <image:b>',
    assets: {
      '<image:a>': { type: 'image', format: 'png', data_base64: pngB64 },
      '<image:b>': { type: 'image', format: 'jpeg', data_base64: jpegB64 },
    },
    questions: { match: { type: 'noul', instructions: 'Do they match?' } },
  });
  assertEquals(putStreamSpy.mock.calls.length, 1);
  // Only 8-byte ranged header sniffs hit `get`; full image bytes stream via `getStream`.
  assertEquals(getSpy.mock.calls.length, 2);
  for (const call of getSpy.mock.calls) {
    assertEquals(call[1]?.length, 8);
  }
  assertEquals(deleteKeysSpy.mock.calls.length, 1);

  // 2. Cross-dialect OpenAI Decisions target.
  await saveDecisionUpstream(repo, { protocol: 'openai-decisions' });
  let seenOpenAI: Record<string, unknown> | undefined;
  await withMockedFetch(
    async request => {
      seenOpenAI = (await request.json()) as Record<string, unknown>;
      return jsonResponse({
        model: 'gpt-6-luna',
        answers: [{ type: 'predicate', name: 'match', probability: 0.8 }],
        usage: { input_tokens: 400, output_tokens: 0 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-api-key': apiKey.key,
        },
        body: multipartBody,
      });
      assertEquals(response.status, 200);
    },
  );
  await flushAsyncWork();
  assertEquals(seenOpenAI, {
    model: 'raw-decision',
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: 'Compare ' },
        { type: 'input_image', image_url: `data:image/png;base64,${pngB64}` },
        { type: 'input_text', text: ' and ' },
        { type: 'input_image', image_url: `data:image/jpeg;base64,${jpegB64}` },
      ],
    }],
    questions: [{ type: 'predicate', name: 'match', instructions: 'Do they match?' }],
  });

  // 3. Cross-dialect Gemini Decisions target.
  await saveDecisionUpstream(repo, { protocol: 'gemini-decisions' });
  let seenGemini: Record<string, unknown> | undefined;
  await withMockedFetch(
    async request => {
      seenGemini = (await request.json()) as Record<string, unknown>;
      return jsonResponse({
        model: 'gemini-decision-1',
        answers: { match: { type: 'noul', noul: 0.75, confidence: 0.9 } },
        usage: { input_tokens: 450, output_tokens: 0 },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/systemone', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-api-key': apiKey.key,
        },
        body: multipartBody,
      });
      assertEquals(response.status, 200);
    },
  );
  await flushAsyncWork();
  assertEquals(seenGemini, {
    model: 'raw-decision',
    input: [
      { type: 'text', text: 'Compare ' },
      { type: 'image', data: pngB64, mime_type: 'image/png' },
      { type: 'text', text: ' and ' },
      { type: 'image', data: jpegB64, mime_type: 'image/jpeg' },
    ],
    questions: { match: { type: 'noul', instructions: 'Do they match?' } },
  });
  assertEquals(deleteKeysSpy.mock.calls.length, 3);
});
