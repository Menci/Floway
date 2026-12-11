import { createGatewayServices, type GatewayAuth, type GatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import type { GatewayModelCandidate } from '../../../../src/data-plane/upstreams/resolution.ts';
import type { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import type { ApiKey, Repo, User } from '../../../../src/repo/types.ts';
import { initGatewayRuntimeBindingsResolver, type GatewayRuntimeBindings } from '../../../../src/runtime/bindings.ts';
import { installDumpStubs, type DumpStubHandle } from '../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import { createInMemoryImageProcessor, MemoryFileStore, type ImageCacheStore } from '@floway-dev/platform';
import {
  OPTIONAL_FLAG_IDS,
  upstreamRegistry,
  type FlagDefaults,
  type UpstreamModel,
  type UpstreamPipelineMap,
  type UpstreamRegistration,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const TEST_SERVER_SECRET = 'ab'.repeat(32);

export const makeTestUser = (overrides: Partial<User> = {}): User => ({
  id: 1,
  username: 'tester',
  passwordHash: null,
  isAdmin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
  ...overrides,
});

export const makeTestApiKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_pipeline_test',
  userId: 1,
  name: 'pipeline-test',
  key: 'sk-pipeline-test',
  serverSecret: TEST_SERVER_SECRET,
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: null,
  openaiResponsesRetentionSeconds: 0,
  ...overrides,
});

export const makeTestAuth = (overrides: Partial<GatewayAuth> = {}): GatewayAuth => {
  const apiKey = overrides.apiKey ?? makeTestApiKey();
  return {
    user: overrides.user ?? makeTestUser(),
    apiKey,
    upstreamIds: overrides.upstreamIds ?? apiKey.upstreamIds,
    randomizeUpstreams: overrides.randomizeUpstreams ?? apiKey.randomizeUpstreams,
  };
};

export const makeTestUpstreamSnapshot = (overrides: Partial<UpstreamSnapshot> = {}): UpstreamSnapshot => ({
  id: 'up_test_1',
  kind: 'custom',
  version: 1,
  config: {},
  proxyFallbackList: [],
  ...overrides,
});

export const makeTestUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'gpt-test',
  upstreamModelId: 'gpt-test-wire',
  kind: 'chat',
  limits: { max_output_tokens: 4096, max_context_window_tokens: 128_000 },
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {}, geminiGenerateContent: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  enabledFlags: [],
  ...overrides,
});

export const makeTestCandidate = (overrides: {
  readonly upstream?: Partial<UpstreamSnapshot>;
  readonly model?: Partial<UpstreamModel>;
  readonly rules?: GatewayModelCandidate['rules'];
} = {}): GatewayModelCandidate => ({
  upstream: makeTestUpstreamSnapshot(overrides.upstream),
  model: makeTestUpstreamModel(overrides.model),
  ...(overrides.rules !== undefined ? { rules: overrides.rules } : {}),
});

export const makeInMemoryImageCacheStore = (): ImageCacheStore => {
  const entries = new Map<string, Uint8Array>();
  return {
    get: async key => entries.get(key) ?? null,
    put: async (key, value) => { entries.set(key, value); },
    sweepExpired: async () => {},
  };
};

export interface TestPipelineEnv {
  readonly repo: InMemoryRepo;
  readonly dumpStubs: DumpStubHandle;
  readonly bindings: GatewayRuntimeBindings;
  readonly services: GatewayServices;
}

export const createTestPipelineEnv = (options: {
  readonly auth?: Partial<GatewayAuth>;
  readonly dump?: DumpAccumulator | null;
  readonly runtimeLocation?: string;
  readonly repo?: InMemoryRepo;
} = {}): TestPipelineEnv => {
  const repo = options.repo ?? new InMemoryRepo();
  const dumpStubs = installDumpStubs(() => {}, () => {});
  const bindings: GatewayRuntimeBindings = {
    repo: repo as Repo,
    imageProcessor: createInMemoryImageProcessor(),
    imageCacheStore: makeInMemoryImageCacheStore(),
    dumpStore: dumpStubs.store,
    dumpBroker: dumpStubs.broker,
    fileStore: new MemoryFileStore(),
  };
  initGatewayRuntimeBindingsResolver(() => bindings);
  const services = createGatewayServices({
    auth: makeTestAuth(options.auth),
    startedAt: 1_700_000_000_000,
    runtimeLocation: options.runtimeLocation ?? 'LOCAL',
    bindings,
    dump: options.dump ?? null,
    externalResourceFetcher: async () => new Response(null, { status: 404 }),
  });
  return { repo, dumpStubs, bindings, services };
};

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

export const makeTestUpstreamRegistration = (
  kind: UpstreamRegistration['kind'],
  pipelines: UpstreamPipelineMap,
): UpstreamRegistration => ({
  kind,
  defaultFlags: EMPTY_FLAG_DEFAULTS,
  pipelines,
  getModels: async () => [],
});

export const withUpstreamRegistrations = <T>(
  registrations: readonly UpstreamRegistration[],
  fn: () => T,
): T => {
  const previous = upstreamRegistry.list();
  upstreamRegistry.replaceAllForTesting(registrations);
  try {
    return fn();
  } finally {
    upstreamRegistry.replaceAllForTesting(previous);
  }
};
