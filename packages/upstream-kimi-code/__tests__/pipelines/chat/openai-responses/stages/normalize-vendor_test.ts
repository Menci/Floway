import { expect, test } from 'vitest';

import { normalizeOpenAIResponsesVendor } from '../../../../../src/pipelines/chat/openai-responses/stages/normalize-vendor.ts';
import { kimiCodeFactsFor } from '../../../../../src/pipelines/common/facts.ts';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

test('openaiResponses normalize-vendor rewrites disabled reasoning per flag and preserves response canary', async () => {
  const seen: CanonicalOpenAIResponsesPayload[] = [];
  const canary = createResponseCanary(kimiCodeFactsFor<'openaiResponses'>());
  const ending = canary.space.defineStage({
    name: 'test.ending',
    request: { needs: { payload: required<CanonicalOpenAIResponsesPayload>() } },
    return: { provides: {} },
    async execute(facts) {
      seen.push(facts.payload);
      return {};
    },
  });

  const pipeline = canary.space.compose('test.responses.normalize-vendor', {
    entry: {
      model: required<UpstreamModelSnapshot>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    exit: {},
    stages: [canary.assert, normalizeOpenAIResponsesVendor, canary.inject],
    ending,
  });

  for (const [flags, payload, expected] of [
    [['vendor-deepseek'], { model: 'm', input: [], reasoning: { effort: 'none' } }, { model: 'm', input: [], thinking: { type: 'disabled' } }],
    [['vendor-qwen'], { model: 'm', input: [], reasoning: { effort: 'none' } }, { model: 'm', input: [], enable_thinking: false }],
    [['vendor-kimi'], { model: 'm', input: [], reasoning: { effort: 'none' } }, { model: 'm', input: [], reasoning: { effort: 'none' } }],
    [['vendor-deepseek'], { model: 'm', input: [], reasoning: { effort: 'high' } }, { model: 'm', input: [], reasoning: { effort: 'high' } }],
  ] as const) {
    seen.length = 0;
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(asEntry(pipeline), {
      model: stubUpstreamModelSnapshot({ enabledFlags: [...flags] }),
      payload: { ...payload, input: [...payload.input] },
    }, { services: createTestUpstreamServices() });
    await call;
    host.discard(call);
    host.close();
    expect(seen).toEqual([expected]);
  }
});
