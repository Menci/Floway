import { createGatewayServices, type GatewayAuth, type GatewayServices } from '../../../src/pipelines/common/services.ts';
import type {
  InboundHttpBodyReadError,
  InboundHttpRawBody,
  InboundHttpRequestBody,
  InboundHttpResponseBody,
} from '../../../src/pipelines/common/space.ts';
import {
  setDispatchUpstreamOverridesForTesting,
  type UpstreamDispatchTestHandler,
  type UpstreamDispatchTestOverrides,
} from '../../../src/pipelines/common/stages/dispatch-upstream.ts';
import { resetCompiledDataPlaneForTesting } from '../../../src/pipelines/compiled.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import type { DumpAccumulator } from '@floway-dev/gateway-dump';
import { installDumpStubs, type DumpStubHandle } from '@floway-dev/gateway-dump/testing';
import type { ApiKey, Repo, User } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { initGatewayRuntimeBindingsResolver, type GatewayRuntimeBindings } from '@floway-dev/gateway-runtime';
import { createStream, isStream, ok, type HostScope, type Result, type Scope } from '@floway-dev/pipeline';
import type { FileStore } from '@floway-dev/platform';
import { createInMemoryImageProcessor, MemoryFileStore } from '@floway-dev/test-utils';
import {
  upstreamRegistry,
  type ProtocolOp,
  type UpstreamModel,
  type UpstreamPipelineMap,
  type UpstreamRegistration,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import { installMockUpstreamRegistrations, STUB_UPSTREAM_OPTIONS } from '@floway-dev/upstream/testing';

export const TEST_SERVER_SECRET = 'ab'.repeat(32);

export const makeTestUser = (overrides: Partial<User> = {}): User => ({
  id: 1,
  username: 'tester',
  email: null,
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
  enabled: true,
  upstreamIds: null,
  deletedAt: null,
  dumpRetentionSeconds: null,
  ...overrides,
});

const makeTestAuth = (overrides: Partial<GatewayAuth> = {}): GatewayAuth => {
  const apiKey = overrides.apiKey ?? makeTestApiKey();
  return {
    user: overrides.user ?? makeTestUser(),
    apiKey,
    upstreamIds: overrides.upstreamIds ?? apiKey.upstreamIds,
    clientSettings: overrides.clientSettings ?? resolveClientSettings({}),
  };
};

export const makeTestCustomUpstreamConfig = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  baseUrl: 'https://custom.example.com',
  apiKey: '',
  endpoints: {
    openaiChatCompletions: {},
    openaiResponses: {},
    anthropicMessages: {},
    geminiGenerateContent: {},
  },
  ingressHeadersRules: [],
  modelsFetch: { enabled: false, authStyle: 'bearer' },
  openaiResponsesRetentionSeconds: 0,
  ...overrides,
});

export const makeTestUpstreamSnapshot = (overrides: Partial<UpstreamSnapshot> = {}): UpstreamSnapshot => ({
  id: 'up_test_1',
  kind: 'custom',
  version: 1,
  config: makeTestCustomUpstreamConfig(),
  proxyFallbackList: [],
  ...overrides,
});

export const makeTestUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'gpt-test',
  upstreamModelId: 'gpt-test-wire',
  kind: 'generation',
  limits: { max_output_tokens: 4096, max_context_window_tokens: 128_000 },
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {}, geminiGenerateContent: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  options: STUB_UPSTREAM_OPTIONS,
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

export interface TestPipelineEnv<TRepo extends Repo = InMemoryRepo> {
  readonly repo: TRepo;
  readonly fileStore: FileStore;
  readonly dumpStubs: DumpStubHandle;
  readonly bindings: GatewayRuntimeBindings;
  readonly services: GatewayServices;
}

interface TestPipelineEnvBaseOptions {
  readonly auth?: Partial<GatewayAuth>;
  readonly dump?: DumpAccumulator | null;
  readonly runtimeLocation?: string;
  readonly fileStore?: FileStore;
  readonly externalResourceFetcher?: GatewayRuntimeBindings['externalResourceFetcher'];
}

export function createTestPipelineEnv<TRepo extends Repo>(options: TestPipelineEnvBaseOptions & { readonly repo: TRepo }): TestPipelineEnv<TRepo>;
export function createTestPipelineEnv(options?: TestPipelineEnvBaseOptions): TestPipelineEnv<InMemoryRepo>;
export function createTestPipelineEnv(options: TestPipelineEnvBaseOptions & { readonly repo?: Repo } = {}): TestPipelineEnv<Repo> {
  installMockUpstreamRegistrations();
  resetCompiledDataPlaneForTesting();
  const repo = options.repo ?? new InMemoryRepo();
  const fileStore = options.fileStore ?? new MemoryFileStore();
  const dumpStubs = installDumpStubs(() => {}, () => {});
  const bindings: GatewayRuntimeBindings = {
    repo,
    fileStore,
    imageProcessor: createInMemoryImageProcessor(),
    externalResourceFetcher: options.externalResourceFetcher ?? (async () => new Response(null, { status: 404 })),
    dumpStore: dumpStubs.store,
    dumpBroker: dumpStubs.broker,
  };
  initGatewayRuntimeBindingsResolver(() => bindings);
  const services = createGatewayServices({
    auth: makeTestAuth(options.auth),
    startedAt: 1_700_000_000_000,
    runtimeLocation: options.runtimeLocation ?? 'LOCAL',
    bindings,
    dump: options.dump ?? null,
    clientSignal: new AbortController().signal,
    onAfterDrain: () => {},
  });
  return { repo, fileStore, dumpStubs, bindings, services };
}

const textEncoder = new TextEncoder();

export const rawHttpBodyFromInboundBody = (
  scope: Scope,
  body: InboundHttpRequestBody,
): InboundHttpRawBody => {
  if (body.kind === 'none') return null;
  let bytes: Uint8Array;
  if (body.kind === 'json') {
    bytes = textEncoder.encode(JSON.stringify(body.value));
  } else if (body.kind === 'invalid-json') {
    bytes = textEncoder.encode('{invalid');
  } else if (body.kind === 'invalid-multipart') {
    bytes = textEncoder.encode('not-a-multipart-body');
  } else {
    throw new Error('rawHttpBodyFromInboundBody does not synthesize multipart payloads; pass HTTP bytes via servePipelineHttp');
  }
  return createStream<Result<Uint8Array, InboundHttpBodyReadError>>(scope, () =>
    (async function* () {
      yield ok(bytes);
    })());
};

export const readInboundHttpResponseText = async (
  host: Pick<HostScope, 'open'>,
  body: InboundHttpResponseBody,
): Promise<string> => {
  if (body === null) return '';
  if (!isStream(body)) {
    return body instanceof Uint8Array ? new TextDecoder().decode(body) : JSON.stringify(body);
  }
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for await (const item of host.open(body)) {
    if (item.ok) parts.push(decoder.decode(item.value, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail.length > 0) parts.push(tail);
  return parts.join('');
};

export const makeTestUpstreamRegistration = (
  kind: UpstreamRegistration['kind'],
  pipelines: UpstreamPipelineMap,
): UpstreamRegistration => ({
  kind,
  defaultOptions: STUB_UPSTREAM_OPTIONS,
  catalogMode: 'remote',
  pipelines,
  getModels: async () => [],
});

export const withUpstreamRegistrations = <T>(
  registrations: readonly UpstreamRegistration[],
  fn: () => T,
): T => {
  const previous = upstreamRegistry.list();
  upstreamRegistry.replaceAllForTesting(registrations);
  resetCompiledDataPlaneForTesting();
  try {
    return fn();
  } finally {
    upstreamRegistry.replaceAllForTesting(previous);
    resetCompiledDataPlaneForTesting();
  }
};

export type UpstreamHandlerMap = Readonly<
  Record<string, Partial<{ readonly [Op in ProtocolOp]: UpstreamDispatchTestHandler<Op> }>>
>;

export const withUpstreamHandlers = async <T>(
  overrides: UpstreamDispatchTestOverrides | UpstreamHandlerMap,
  fn: () => T | Promise<T>,
): Promise<T> => {
  const map: UpstreamDispatchTestOverrides = overrides instanceof Map
    ? overrides
    : new Map(Object.entries(overrides));
  const previous = setDispatchUpstreamOverridesForTesting(map);
  try {
    return await fn();
  } finally {
    setDispatchUpstreamOverridesForTesting(previous);
  }
};
