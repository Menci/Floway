import { expect, expectTypeOf, it } from 'vitest';

import { OPTIONAL_FLAG_IDS, type FlagDefaults } from '../src/flags.ts';
import { httpTerminal } from '../src/http-terminal.ts';
import type { UpstreamModel, UpstreamRecord } from '../src/model.ts';
import type { UpstreamPlugin } from '../src/module.ts';
import {
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  upstreamFactsFor,
  type UpstreamEntryFacts,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '../src/pipeline-facts.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import {
  assertResponseCanary,
  createResponseCanary,
  createTestUpstreamServices,
  injectResponseCanary,
  stubUpstreamModelSnapshot,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';

const record: UpstreamRecord = {
  id: 'upstream-1',
  kind: 'custom',
  name: 'Primary Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 15,
  sortOrder: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { baseUrl: 'https://api.example.test' },
  state: { accessToken: 'volatile-secret' },
  flagOverrides: { 'openai-responses-store-false': true },
  disabledPublicModelIds: ['disabled-model'],
  proxyFallbackList: [
    { id: 'proxy-a', colos: ['SJC', 'LAX'] },
    { id: 'direct_fetch' },
  ],
  modelPrefix: null,
  hue: 210,
};

const model: UpstreamModel = {
  id: 'public-model',
  upstreamModelId: 'native-model',
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  kind: 'chat',
  limits: { max_output_tokens: 4096 },
  endpoints: { openaiChatCompletions: {}, openaiEmbeddings: {} },
  enabledFlags: new Set(['openai-responses-store-false']),
  flagOverrides: { 'openai-responses-store-false': true },
};

it('projects immutable snapshots with proxyFallbackList and array enabledFlags', () => {
  const upstream = toUpstreamSnapshot(record);
  expect(upstream).toEqual({
    id: 'upstream-1',
    kind: 'custom',
    name: 'Primary Custom',
    config: { baseUrl: 'https://api.example.test' },
    proxyFallbackList: [
      { id: 'proxy-a', colos: ['SJC', 'LAX'] },
      { id: 'direct_fetch' },
    ],
  });
  expect(upstream).not.toHaveProperty('state');
  expect(upstream).not.toHaveProperty('flagOverrides');
  expect(Object.hasOwn(upstream.proxyFallbackList[1]!, 'colos')).toBe(false);

  // Snapshot arrays are detached from the source record.
  record.proxyFallbackList[0]!.colos!.push('ORD');
  expect(upstream.proxyFallbackList[0]!.colos).toEqual(['SJC', 'LAX']);
  record.proxyFallbackList[0]!.colos!.pop();

  const modelSnapshot = toUpstreamModelSnapshot(model);
  expect(modelSnapshot.enabledFlags).toEqual(['openai-responses-store-false']);
  expect(modelSnapshot).not.toHaveProperty('flagOverrides');
  expect(modelSnapshot.upstreamModelId).toBe('native-model');

  const stubbedUpstream = stubUpstreamSnapshot({ id: 'stub-id' });
  expect(stubbedUpstream).toEqual({
    id: 'stub-id',
    kind: 'custom',
    name: 'Test Upstream',
    config: {},
    proxyFallbackList: [],
  });
  const stubbedModel = stubUpstreamModelSnapshot({ id: 'stub-model' });
  expect(stubbedModel.id).toBe('stub-model');
  expect(stubbedModel.enabledFlags).toEqual([]);
});

it('enforces exact 15 operations, covariant closed pipeline boundaries, and service contravariance', () => {
  type ExpectedOperations =
    | 'alphaSearch'
    | 'anthropicMessages'
    | 'anthropicMessagesCountTokens'
    | 'decision'
    | 'geminiGenerateContent'
    | 'geminiGenerateContentCountTokens'
    | 'openaiAudioTranscriptions'
    | 'openaiChatCompletions'
    | 'openaiCompletions'
    | 'openaiEmbeddings'
    | 'openaiImagesEdits'
    | 'openaiImagesGenerations'
    | 'openaiResponses'
    | 'openaiResponsesCompact'
    | 'rerank';

  expectTypeOf<UpstreamOperation>().toEqualTypeOf<ExpectedOperations>();

  // @ts-expect-error audio/speech is excluded from UpstreamOperation.
  const excludedOp: UpstreamOperation = 'openaiAudioSpeech';
  void excludedOp;

  const base = upstreamFactsFor<'openaiEmbeddings'>();
  const extended = base.extend<{ privateTag: string }, { privateMeta: number }>();

  const dialWithoutUsageKey = extended.defineStage({
    name: 'provider.dial',
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
        provides: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.body': required<Uint8Array | null>(),
        },
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        },
        consumes: ['http.error'],
      },
    },
    async execute(facts, scope) {
      const { 'http.error': _, ...back } = await scope.next({
        ...facts,
        'http.url': 'https://api.example.test/v1/embeddings',
        'http.method': 'POST',
        'http.body': new TextEncoder().encode(JSON.stringify(facts.payload)),
      });
      return { ...back, outcome: { kind: 'result', result: { data: [] } } };
    },
  });

  // Omitting usageModelKey is assignable to UpstreamPipeline.
  const withoutUsageKey = extended.compose('provider.embeddings.no-key', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [dialWithoutUsageKey],
    ending: httpTerminal,
  });
  const okWithoutKey: UpstreamPipeline<'openaiEmbeddings'> = withoutUsageKey;
  expect(okWithoutKey.name).toBe('provider.embeddings.no-key');

  // Optional usageModelKey is assignable to UpstreamPipeline.
  const withOptionalKey = base.compose('provider.embeddings.opt-key', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: base.defineStage({
      name: 'provider.opt-end',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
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
        return { http: null, outcome: { kind: 'result', result: {} } };
      },
    }),
  });
  const okOptionalKey: UpstreamPipeline<'openaiEmbeddings'> = withOptionalKey;
  expect(okOptionalKey.name).toBe('provider.embeddings.opt-key');

  // Required usageModelKey and subset entry (omitting model) are assignable to UpstreamPipeline.
  const withRequiredKeyAndSubsetEntry = base.compose('provider.embeddings.req-key', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: required<string>(),
    },
    stages: [],
    ending: base.defineStage({
      name: 'provider.req-end',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          usageModelKey: required<string>(),
        },
      },
      async execute() {
        return { http: null, outcome: { kind: 'result', result: {} }, usageModelKey: 'model-key' };
      },
    }),
  });
  const okRequiredKey: UpstreamPipeline<'openaiEmbeddings'> = withRequiredKeyAndSubsetEntry;
  expect(okRequiredKey.name).toBe('provider.embeddings.req-key');

  // Leaking a private exit key is rejected by closed output key covariance.
  const leakingExit = extended.compose('provider.embeddings.leak-exit', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      privateMeta: required<number>(),
    },
    stages: [],
    ending: extended.defineStage({
      name: 'provider.leak-end',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          privateMeta: required<number>(),
        },
      },
      async execute() {
        return { http: null, outcome: { kind: 'result', result: {} }, privateMeta: 42 };
      },
    }),
  });
  // @ts-expect-error privateMeta is outside UpstreamExitFacts<'openaiEmbeddings'>.
  const badExit: UpstreamPipeline<'openaiEmbeddings'> = leakingExit;
  void badExit;

  // Requiring or accepting an undeclared private entry key is rejected by closed input key covariance.
  const leakingEntry = extended.compose('provider.embeddings.leak-entry', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      privateTag: optional<string>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [],
    ending: extended.defineStage({
      name: 'provider.leak-entry-end',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
          privateTag: optional<string>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        },
      },
      async execute() {
        return { http: null, outcome: { kind: 'result', result: {} } };
      },
    }),
  });
  // @ts-expect-error privateTag is outside UpstreamEntryFacts<'openaiEmbeddings'>.
  const badEntry: UpstreamPipeline<'openaiEmbeddings'> = leakingEntry;
  void badEntry;

  // Requiring stricter services is rejected by service contravariance.
  interface ExtraServices extends UpstreamServices {
    readonly extra: () => void;
  }
  const extraServiceSpace = base.extend<object, object, ExtraServices>();
  const stricterServices = extraServiceSpace.compose('provider.embeddings.extra-svc', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [],
    ending: extraServiceSpace.defineStage({
      name: 'provider.extra-svc-end',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        },
      },
      async execute() {
        return { http: null, outcome: { kind: 'result', result: {} } };
      },
    }),
  });
  // @ts-expect-error ExtraServices is not satisfied by UpstreamServices.
  const badServices: UpstreamPipeline<'openaiEmbeddings'> = stricterServices;
  void badServices;

  const defaultFlags = Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults;
  const plugin: UpstreamPlugin = {
    kind: 'custom',
    defaultFlags,
    getModels: async () => [],
    runScheduledTask: async () => {},
    pipelines: {
      openaiEmbeddings: withoutUsageKey,
    },
  };
  expect(plugin.pipelines.openaiEmbeddings).toBe(withoutUsageKey);
});

it('rejects mismatched exact type arguments on operation facts', () => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  space.defineStage({
    name: 'bad.type-arg',
    through: {
      request: {
        needs: {
          // @ts-expect-error payload must match OpenAIEmbeddingsPayload identically.
          payload: required<string>(),
        },
        provides: {},
        consumes: [],
      },
      response: {
        needs: {},
        provides: {},
        consumes: [],
      },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });
});

it('verifies stage open-set response handoff through test-utils canary helpers', async () => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(space);

  const validPassThrough = space.defineStage({
    name: 'subject.pass-through',
    through: {
      request: {
        needs: { payload: required<UpstreamPayload<'openaiEmbeddings'>>() },
        provides: {},
        consumes: [],
      },
      response: {
        needs: { outcome: required<UpstreamOutcome<'openaiEmbeddings'>>() },
        provides: {},
        consumes: [],
      },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const droppingStage = space.defineStage({
    name: 'subject.drops-canary',
    through: {
      request: {
        needs: { payload: required<UpstreamPayload<'openaiEmbeddings'>>() },
        provides: {},
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        },
        provides: { outcome: required<UpstreamOutcome<'openaiEmbeddings'>>() },
        consumes: [],
      },
    },
    async execute(facts, scope) {
      const back = await scope.next(facts);
      return { http: back.http, outcome: { kind: 'result', result: { overwritten: true } } };
    },
  });

  const stubEnding = space.defineStage({
    name: 'stub.ending',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      },
    },
    async execute() {
      return { http: null, outcome: { kind: 'result', result: { data: [] } } };
    },
  });

  const entryFacts: UpstreamEntryFacts<'openaiEmbeddings'> = {
    'http.headers': [],
    upstream: stubUpstreamSnapshot(),
    model: stubUpstreamModelSnapshot(),
    payload: { model: 'test-model', input: 'hello' },
  };
  const services = createTestUpstreamServices();
  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });

  const goodEntry = asEntry(canary.space.compose('canary.good', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [canary.assert, validPassThrough, canary.inject],
    ending: stubEnding,
  }));
  const okCall = host.run(goodEntry, entryFacts, { services });
  expect(await okCall).toEqual({ http: null, outcome: { kind: 'result', result: { data: [] } } });
  host.discard(okCall);

  const badEntry = asEntry(canary.space.compose('canary.bad', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [canary.strip, droppingStage, canary.inject],
    ending: stubEnding,
  }));
  await expect(host.run(badEntry, entryFacts, { services })).rejects.toThrow(
    `removed or changed undeclared "${canary.key}"`,
  );

  const plainWithCanary = injectResponseCanary({ ok: true }, canary.token);
  assertResponseCanary(plainWithCanary, canary.token);
  expect(() => assertResponseCanary({ ok: true }, canary.token)).toThrow(canary.key);

  host.close();
});
