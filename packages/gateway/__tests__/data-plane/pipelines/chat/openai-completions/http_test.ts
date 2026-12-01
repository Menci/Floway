import { expect, test } from 'vitest';

import { createOpenAICompletionsHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/openai-completions/http.ts';
import { encodeOpenAICompletions } from '../../../../../src/data-plane/pipelines/chat/openai-completions/stages/encode.ts';
import { includeOpenAICompletionsUsage } from '../../../../../src/data-plane/pipelines/chat/openai-completions/stages/include-usage.ts';
import { parseOpenAICompletions } from '../../../../../src/data-plane/pipelines/chat/openai-completions/stages/parse.ts';
import { gatewayFactsFor } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type ManagedStream, type ProducerScope } from '@floway-dev/pipeline';
import type { OpenAICompletionsStreamEvent } from '@floway-dev/protocols/openai-completions';
import { assertResponseCanary, createResponseCanary } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type ProtocolStreamError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const seedCompletionsUpstream = async (
  upstreams: UpstreamRepo,
  id: string,
  sortOrder: number,
  modelId: string,
): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: `${modelId}-raw`,
          kind: 'chat',
          limits: {},
          endpoints: { openaiCompletions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeCompletionsPlugin = (
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly upstream: UpstreamSnapshot;
      readonly model: UpstreamModelSnapshot;
      readonly payload: UpstreamPayload<'openaiCompletions'>;
    },
    scope: ProducerScope<UpstreamServices>,
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiCompletions'>;
    readonly usageModelKey?: string;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'openaiCompletions'>();
  const stage = space.defineStage({
    name: 'mock.custom.openaiCompletions',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiCompletions'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts, scope) {
      return await handler(facts, scope);
    },
  });

  const pipeline = space.compose('mock.custom.openaiCompletions.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: stage,
  });

  return {
    kind: 'custom',
    defaultFlags: emptyFlagDefaults,
    getModels: async () => [],
    runScheduledTask: async () => {},
    pipelines: { openaiCompletions: pipeline },
  };
};

const drainSse = async (
  host: ReturnType<typeof createTestHost>['host'],
  body: ManagedStream<Uint8Array, HttpStreamError>,
): Promise<string> => {
  let out = '';
  for await (const item of host.read(body)) {
    if (!item.ok) throw item.error.cause;
    out += decoder.decode(item.value);
  }
  return out;
};

test('openaiCompletions JSON folds cached tokens exclusively, records usageModelKey + text_completion performance, and fails over', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedCompletionsUpstream(repo.upstreams, 'up_fail', 1, 'gpt-3.5-turbo-instruct');
  await seedCompletionsUpstream(repo.upstreams, 'up_ok', 2, 'gpt-3.5-turbo-instruct');

  const seen: string[] = [];
  const plugin = makeCompletionsPlugin(async ({ upstream }) => {
    seen.push(upstream.id);
    if (upstream.id === 'up_fail') {
      return {
        http: httpHead(503),
        outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'overloaded' } } },
      };
    }
    return {
      http: httpHead(200),
      outcome: {
        kind: 'result',
        result: {
          id: 'cmpl-1',
          object: 'text_completion',
          created: 1,
          model: 'gpt-3.5-turbo-instruct',
          service_tier: 'priority',
          choices: [{ text: ' world', index: 0, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 25,
            total_tokens: 125,
            prompt_tokens_details: { cached_tokens: 30 },
          },
        },
      },
      usageModelKey: 'instruct-billed-key',
    };
  });

  const entry = asEntry(createOpenAICompletionsHttpPipeline([plugin]));
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(entry, {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hello' })),
    'serve.startedAt': Date.now(),
  }, { services });

  const answer = await call;
  expect(seen).toEqual(['up_fail', 'up_ok']);
  expect(answer.http?.status).toBe(200);
  expect(answer.candidate?.upstream.id).toBe('up_ok');
  await host.read(answer.usage!);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  const usageRows = await repo.usage.listAll();
  expect(usageRows).toHaveLength(1);
  expect(usageRows[0]!.modelKey).toBe('instruct-billed-key');
  expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '70' }));
  expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'input_cache_read_tokens', quantity: '30' }));
  expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'output_tokens', quantity: '25' }));

  const perfRows = await repo.performance.listAll();
  expect(perfRows.some(r => r.operation === 'text_completion' && r.upstream === 'up_ok' && r.neutral === 1)).toBe(true);
});

test('openaiCompletions SSE injects include_usage, suppresses usage-only frame when omitted, handles 204 discard, mid-stream panic, abort-first, and canary', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  await seedCompletionsUpstream(repo.upstreams, 'up_sse', 1, 'gpt-3.5-turbo-instruct');

  // 1. Client omits stream_options.include_usage -> upstream receives include_usage: true, client does NOT see usage-only chunk, usage still metered
  let upstreamPayload: UpstreamPayload<'openaiCompletions'> | undefined;
  const ssePlugin = makeCompletionsPlugin(async ({ payload }, scope) => {
    upstreamPayload = payload;
    return {
      http: httpHead(200, [], performance.now()),
      outcome: {
        kind: 'stream',
        stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError>(async function* () {
          yield {
            ok: true,
            value: {
              id: 'cmpl-s1',
              object: 'text_completion',
              created: 1,
              model: 'gpt-3.5-turbo-instruct',
              choices: [{ text: 'hello', index: 0, finish_reason: null }],
            },
          };
          yield {
            ok: true,
            value: {
              id: 'cmpl-s1',
              object: 'text_completion',
              created: 1,
              model: 'gpt-3.5-turbo-instruct',
              choices: [],
              usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
            },
          };
        }),
      },
    };
  });

  const { services } = createTestGatewayServices({ repo, apiKey });
  const sseEntry = asEntry(createOpenAICompletionsHttpPipeline([ssePlugin]));

  const hOmit = createTestHost();
  const cOmit = hOmit.host.run(sseEntry, {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aOmit = await cOmit;
  const wireOmit = await drainSse(hOmit.host, aOmit.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(upstreamPayload?.stream_options).toEqual({ include_usage: true });
  expect(wireOmit).toContain('"text":"hello"');
  expect(wireOmit).not.toContain('"prompt_tokens":12');
  expect(wireOmit).toContain('data: [DONE]\n\n');
  const obsOmit = await hOmit.host.read(aOmit.usage!);
  expect(obsOmit).toMatchObject({ kind: 'observed', usage: [{ quantities: { input_tokens: '12', output_tokens: '4' } }] });
  hOmit.host.discard(cOmit);
  hOmit.host.close();
  await hOmit.flushBackground();
  expect(hOmit.errors).toEqual([]);

  // 2. Client requests stream_options.include_usage: true -> usage-only chunk IS forwarded
  const hInclude = createTestHost();
  const cInclude = hInclude.host.run(sseEntry, {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      model: 'gpt-3.5-turbo-instruct',
      prompt: 'hi',
      stream: true,
      stream_options: { include_usage: true },
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aInclude = await cInclude;
  const wireInclude = await drainSse(hInclude.host, aInclude.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(wireInclude).toContain('"prompt_tokens":12');
  await hInclude.host.read(aInclude.usage!);
  hInclude.host.discard(cInclude);
  hInclude.host.close();
  await hInclude.flushBackground();
  expect(hInclude.errors).toEqual([]);

  // 2b. service_tier: null on chunk 1 does NOT lock usage prematurely before a later service_tier: 'priority', and events lacking choices do not throw
  const lateTierPlugin = makeCompletionsPlugin(async (_facts, scope) => ({
    http: httpHead(200, [], performance.now()),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError>(async function* () {
        yield {
          ok: true,
          // Event omitting `choices` and carrying `service_tier: null`
          value: {
            id: 'cmpl-t1',
            object: 'text_completion',
            created: 1,
            model: 'gpt-3.5-turbo-instruct',
            service_tier: null,
          } as unknown as OpenAICompletionsStreamEvent,
        };
        yield {
          ok: true,
          value: {
            id: 'cmpl-t1',
            object: 'text_completion',
            created: 1,
            model: 'gpt-3.5-turbo-instruct',
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
        };
        yield {
          ok: true,
          value: {
            id: 'cmpl-t1',
            object: 'text_completion',
            created: 1,
            model: 'gpt-3.5-turbo-instruct',
            choices: [{ text: 'done', index: 0, finish_reason: 'stop' }],
            service_tier: 'priority',
          } as unknown as OpenAICompletionsStreamEvent,
        };
      }),
    },
  }));
  const hTier = createTestHost();
  const cTier = hTier.host.run(asEntry(createOpenAICompletionsHttpPipeline([lateTierPlugin])), {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aTier = await cTier;
  const wireTier = await drainSse(hTier.host, aTier.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(wireTier).toContain('"text":"done"');
  const obsTier = await hTier.host.read(aTier.usage!);
  expect(obsTier).toMatchObject({
    kind: 'observed',
    usage: [{
      quantities: { input_tokens: '10', output_tokens: '5' },
      pricingFacts: { serviceTier: 'priority' },
    }],
  });
  hTier.host.discard(cTier);
  hTier.host.close();
  await hTier.flushBackground();
  expect(hTier.errors).toEqual([]);

  // 2c. Malformed non-error SSE object emits OpenAI internal error payload instead of raw event
  const malformedErrPlugin = makeCompletionsPlugin(async (_facts, scope) => ({
    http: httpHead(200, [], performance.now()),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError>(async function* () {
        yield {
          ok: false,
          error: { kind: 'protocol', event: { foo: 'bar' }, cause: new Error('malformed completions frame') },
        };
      }),
    },
  }));
  const hMalformedErr = createTestHost();
  const cMalformedErr = hMalformedErr.host.run(asEntry(createOpenAICompletionsHttpPipeline([malformedErrPlugin])), {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aMalformedErr = await cMalformedErr;
  const wireMalformed = await drainSse(hMalformedErr.host, aMalformedErr.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(wireMalformed).not.toContain('"foo":"bar"');
  expect(wireMalformed).toContain('"type":"internal_error"');
  expect(wireMalformed).toContain('malformed completions frame');
  await hMalformedErr.host.read(aMalformedErr.usage!);
  hMalformedErr.host.discard(cMalformedErr);
  hMalformedErr.host.close();
  await hMalformedErr.flushBackground();
  expect(hMalformedErr.errors).toEqual([]);

  // 3. 204 null-body discards stream cleanly before wrapStream
  let discarded204 = false;
  const plugin204 = makeCompletionsPlugin(async (_facts, scope) => ({
    http: httpHead(204),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError>(async function* () {
        try {
          yield {
            ok: true,
            value: { id: 'cmpl-204', object: 'text_completion', created: 1, model: 'm', choices: [{ text: 'x', index: 0, finish_reason: null }] },
          };
        } finally {
          discarded204 = true;
        }
      }),
    },
  }));
  const h204 = createTestHost();
  const c204 = h204.host.run(asEntry(createOpenAICompletionsHttpPipeline([plugin204])), {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a204 = await c204;
  expect(a204.http?.status).toBe(204);
  expect(a204.http?.body).toBeNull();
  h204.host.discard(c204);
  h204.host.close();
  await h204.flushBackground();
  expect(h204.errors).toEqual([]);
  expect(discarded204).toBe(true);

  // 4. Mid-stream panic emits OpenAI internal error SSE frame & stamps dump.failed
  const dumpTasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/completions', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: panicServices } = createTestGatewayServices({ repo, apiKey, dump });
  const panicPlugin = makeCompletionsPlugin(async (_facts, scope) => ({
    http: httpHead(200, [], performance.now()),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAICompletionsStreamEvent, ProtocolStreamError>(async function* () {
        yield {
          ok: true,
          value: { id: 'cmpl-p', object: 'text_completion', created: 1, model: 'm', choices: [{ text: 'part', index: 0, finish_reason: null }] },
        };
        throw new Error('completions stream exploded');
      }),
    },
  }));
  const hPanic = createTestHost();
  const cPanic = hPanic.host.run(asEntry(createOpenAICompletionsHttpPipeline([panicPlugin])), {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'hi', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services: panicServices });
  const aPanic = await cPanic;
  const wirePanic = await drainSse(hPanic.host, aPanic.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(wirePanic).toContain('"text":"part"');
  expect(wirePanic).toContain('completions stream exploded');
  await expect(hPanic.host.read(aPanic.usage!)).rejects.toThrow('completions stream exploded');
  hPanic.host.discard(cPanic);
  hPanic.host.close();
  await hPanic.flushBackground();
  expect(hPanic.errors).toEqual([]);
  dump.finalize(200, [['content-type', 'text/event-stream']]);
  await Promise.all(dumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.error).toEqual({ kind: 'failed', reason: 'completions stream exploded' });

  // 5. Response canary on parse -> encode -> include-usage
  const canary = createResponseCanary(gatewayFactsFor<'openaiCompletions'>());
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { payload: required<UpstreamPayload<'openaiCompletions'>>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
      },
    },
    async execute() {
      return {
        http: httpHead(200),
        outcome: {
          kind: 'result',
          result: { id: 'cmpl-c', object: 'text_completion', created: 1, model: 'm', choices: [{ text: 'ok', index: 0, finish_reason: 'stop' }] },
        },
      };
    },
  });
  const canaryPipeline = canary.space.compose('test.completions.canary', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [parseOpenAICompletions, encodeOpenAICompletions, includeOpenAICompletionsUsage, canary.inject],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/completions',
    'http.method': 'POST',
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-3.5-turbo-instruct', prompt: 'canary' })),
    'serve.startedAt': Date.now(),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);
});
