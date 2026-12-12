import { afterEach, expect, test, vi } from 'vitest';

import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  buildCustomUpstreamRecord,
  requestApp,
  setupAppTest,
  sseOpenAIResponsesResponse,
  warmModelsForTest,
} from '../../../../test-utils/app.ts';
import { flushBackground } from '../../../../test-utils/background-tracker.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

test('multi-level inheritance governs OpenAI Responses retention on HTTP requests', async () => {
  const { repo, apiKey } = await setupAppTest({ clientSettings: {} });
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(
    repo.upstreams,
    buildCustomUpstreamRecord({
      id: 'up_responses',
      name: 'Responses Upstream',
      config: {
        baseUrl: 'https://responses.example.com/v1',
        ingressHeadersRules: [],
        apiKey: 'sk-responses',
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        endpoints: { openaiResponses: {} },
      },
    }),
    {
      manualModels: [
        {
          upstreamModelId: 'omni-chat',
          kind: 'chat',
          endpoints: { openaiResponses: {} },
        },
      ],
    },
  );
  await warmModelsForTest();

  await repo.clientSettings.save('global', 'global', {
    openaiResponsesRetentionSeconds: 7 * 86400,
  });

  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    sseOpenAIResponsesResponse({
      id: 'resp_inherit_1',
      object: 'response',
      status: 'completed',
      model: 'omni-chat',
      output: [{ type: 'message', id: 'msg_inherit_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'remembered', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    }),
  );
  const first = await requestApp('/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'omni-chat', input: 'remember this', stream: false }),
  });
  expect(first.status).toBe(200);
  const firstBody = (await first.json()) as { id: string };
  expect(await repo.openaiResponsesSnapshots.lookup(apiKey.id, firstBody.id, 0)).not.toBeNull();

  // Overriding retention to 0 at user scope disables durable writes for the key.
  await repo.clientSettings.save('user', String(apiKey.userId), {
    openaiResponsesRetentionSeconds: 0,
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    sseOpenAIResponsesResponse({
      id: 'resp_inherit_2',
      object: 'response',
      status: 'completed',
      model: 'omni-chat',
      output: [{ type: 'message', id: 'msg_inherit_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ephemeral', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    }),
  );
  const second = await requestApp('/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'omni-chat', input: 'do not store', stream: false }),
  });
  expect(second.status).toBe(200);
  const secondBody = (await second.json()) as { id: string };
  expect(await repo.openaiResponsesSnapshots.lookup(apiKey.id, secondBody.id, 0)).toBeNull();
  await flushBackground();
});
