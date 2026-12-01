import { expect, test } from 'vitest';

import { operationTargetsFor } from '../../../../../src/data-plane/pipelines/common/lib/plugins.ts';
import { createDispatchProviderStage } from '../../../../../src/data-plane/pipelines/common/stages/dispatch-provider.ts';
import { createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../helpers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const samplePayload: OpenAIEmbeddingsPayload = {
  model: 'text-embedding-3-small',
  input: 'hello',
};

test('dispatch-provider routes by upstream.kind using operationTargetsFor and throws on unsupported kinds', async () => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  const customTerminal = space.defineStage({
    name: 'custom.embed',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<OpenAIEmbeddingsPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts) {
      return {
        http: httpHead(200),
        outcome: {
          kind: 'result',
          result: {
            object: 'list',
            model: facts.model.upstreamModelId,
            data: [],
            usage: { prompt_tokens: 1, total_tokens: 1 },
          },
        },
        usageModelKey: `dispatched:${facts.model.upstreamModelId}`,
      };
    },
  });

  const customTarget = space.compose('plugin.custom.embed', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIEmbeddingsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: customTerminal,
  });

  const plugins: UpstreamPlugin[] = [
    {
      kind: 'custom',
      defaultFlags: emptyFlagDefaults,
      getModels: async () => [],
      runScheduledTask: async () => {},
      pipelines: { openaiEmbeddings: customTarget },
    },
  ];
  const targets = operationTargetsFor(plugins, 'openaiEmbeddings');

  const pipeline = space.compose('test.dispatch-provider', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIEmbeddingsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: createDispatchProviderStage('openaiEmbeddings'),
    targets,
  });

  const { services } = createTestGatewayServices();
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ id: 'up_custom', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'embed', upstreamModelId: 'raw-embed' }),
      payload: samplePayload,
    },
    { services },
  );
  const res = await call;
  expect(res.outcome.kind).toBe('result');
  expect(res.usageModelKey).toBe('dispatched:raw-embed');
  host.discard(call);

  await expect(host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ id: 'up_azure', kind: 'azure' }),
      model: stubUpstreamModelSnapshot({ id: 'embed', upstreamModelId: 'raw-embed' }),
      payload: samplePayload,
    },
    { services },
  )).rejects.toThrow('Upstream kind "azure" does not support operation "openaiEmbeddings"');

  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('dispatch-provider preserves response canary returned from the target pipeline', async () => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(space);
  const terminal = canary.space.defineStage({
    name: 'canary.embed',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<OpenAIEmbeddingsPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute() {
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: { object: 'list', data: [] } },
      };
    },
  });
  const canaryTarget = canary.space.compose('plugin.canary.embed', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIEmbeddingsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: optional<string>(),
      [canary.key]: required<symbol>(),
    },
    stages: [canary.inject],
    ending: terminal,
  });
  const pipeline = canary.space.compose('test.dispatch-provider.canary', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<OpenAIEmbeddingsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [canary.assert],
    ending: createDispatchProviderStage('openaiEmbeddings'),
    targets: { custom: canaryTarget },
  });

  const { services } = createTestGatewayServices();
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ id: 'up_custom', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'embed', upstreamModelId: 'raw-embed' }),
      payload: samplePayload,
    },
    { services },
  );
  const res = await call;
  expect(res.outcome.kind).toBe('result');
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});
