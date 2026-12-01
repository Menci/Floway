import { expect, test } from 'vitest';

import { gatewayFactsFor, type UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { storeUsage } from '../../../../../src/data-plane/pipelines/common/stages/store-usage.ts';
import { createTestGatewayServices, createTestHost } from '../helpers.ts';
import { asEntry, required, type Deferred } from '@floway-dev/pipeline';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamModelSnapshot, UpstreamSnapshot } from '@floway-dev/upstream';

test('store-usage persists billable observations immediately via detach, skips non-billable, and preserves response canary', async () => {
  const base = gatewayFactsFor<'openaiChatCompletions'>();
  const canary = createResponseCanary(base);
  const { repo, apiKey, services } = createTestGatewayServices();

  const makePipeline = (name: string, observation: UsageObservation) => {
    const downstream = canary.space.defineStage({
      name: `${name}.downstream`,
      request: { needs: {} },
      return: { provides: { usage: required<Deferred<UsageObservation>>() } },
      async execute(_facts, scope) {
        return { usage: scope.createDeferred(async () => observation) };
      },
    });
    return canary.space.compose(name, {
      entry: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
      exit: { usage: required<Deferred<UsageObservation>>() },
      stages: [canary.assert, storeUsage, canary.inject],
      ending: downstream,
    });
  };

  const entryFacts = {
    upstream: stubUpstreamSnapshot({ id: 'up_billing', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'gpt-5', upstreamModelId: 'gpt-5-raw' }),
  };

  const { host, errors, flushBackground } = createTestHost();
  const billable: UsageObservation = {
    kind: 'observed',
    modelKey: 'gpt-5-fast',
    usage: [
      { quantities: { input_tokens: '10', output_tokens: '5' }, pricingFacts: {}, reported: true },
      { quantities: { input_tokens: '20', output_tokens: '7' }, pricingFacts: {}, reported: true },
    ],
  };
  const callBillable = host.run(asEntry(makePipeline('test.store.billable', billable)), entryFacts, { services });
  const resBillable = await callBillable;
  expect(await host.read(resBillable.usage)).toEqual(billable);
  host.discard(callBillable);

  const callEmpty = host.run(
    asEntry(makePipeline('test.store.empty', { kind: 'observed', usage: [] })),
    entryFacts,
    { services },
  );
  const emptyRes = await callEmpty;
  expect(await host.read(emptyRes.usage)).toEqual({ kind: 'observed', usage: [] });
  host.discard(callEmpty);

  const callError = host.run(
    asEntry(makePipeline('test.store.error', { kind: 'upstream-error' })),
    entryFacts,
    { services },
  );
  const errorRes = await callError;
  expect(await host.read(errorRes.usage)).toEqual({ kind: 'upstream-error' });
  host.discard(callError);

  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  const rows = await repo.usage.listAll();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    keyId: apiKey.id,
    upstream: 'up_billing',
    model: 'gpt-5',
    modelKey: 'gpt-5-fast',
    requests: 2,
  });
  expect(rows[0]!.metrics).toEqual([
    { metric: 'input_tokens', quantity: '30', unitPrice: null },
    { metric: 'output_tokens', quantity: '12', unitPrice: null },
  ]);
});

test('store-usage rethrows repository write failures to waitUntil with the original error', async () => {
  const base = gatewayFactsFor<'openaiChatCompletions'>();
  const { repo, services } = createTestGatewayServices();
  const writeFailure = new Error('sqlite busy');
  repo.usage.record = () => Promise.reject(writeFailure);

  const downstream = base.defineStage({
    name: 'downstream',
    request: { needs: {} },
    return: { provides: { usage: required<Deferred<UsageObservation>>() } },
    async execute(_facts, scope) {
      return {
        usage: scope.createDeferred(async (): Promise<UsageObservation> => ({
          kind: 'observed',
          modelKey: 'gpt-5',
          usage: [{ quantities: { input_tokens: '1' }, pricingFacts: {}, reported: true }],
        })),
      };
    },
  });

  const pipeline = base.compose('test.store.failure', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: { usage: required<Deferred<UsageObservation>>() },
    stages: [storeUsage],
    ending: downstream,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(
    asEntry(pipeline),
    {
      upstream: stubUpstreamSnapshot({ id: 'up_err', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'gpt-5', upstreamModelId: 'gpt-5' }),
    },
    { services },
  );
  const res = await call;
  await host.read(res.usage);
  host.discard(call);
  host.close();

  await flushBackground();
  expect(errors).toEqual([writeFailure]);
});
