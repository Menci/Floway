import { createGatewayServices, type CreateGatewayServicesOptions, type GatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { createHostScope, type RootHostScope } from '@floway-dev/pipeline';
import { OPTIONAL_FLAG_IDS, type FlagDefaults } from '@floway-dev/upstream';

export const emptyFlagDefaults: FlagDefaults = Object.freeze(
  Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults,
);

export const httpHead = (
  status: number,
  headers: HttpHeaders = [],
  startedAt?: number,
): HttpResponseFact => ({
  status,
  statusText: '',
  headers,
  body: null,
  ...(startedAt === undefined ? {} : { startedAt }),
});

export const buildTestApiKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_pipeline_common',
  userId: 1,
  name: 'Pipeline Common Test Key',
  key: 'sk-test-key',
  serverSecret: '11'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: null,
  openaiResponsesRetentionSeconds: 86_400,
  ...overrides,
});

export const testAdminSubject: Pick<User, 'id' | 'isAdmin'> = {
  id: 1,
  isAdmin: true,
};

export interface TestHostHarness {
  readonly controller: AbortController;
  readonly host: RootHostScope;
  readonly background: Promise<unknown>[];
  readonly errors: unknown[];
  readonly flushBackground: () => Promise<void>;
}

export const createTestHost = (): TestHostHarness => {
  const controller = new AbortController();
  const background: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: work => {
      background.push(work.catch(error => { errors.push(error); }));
    },
  });
  return {
    controller,
    host,
    background,
    errors,
    flushBackground: async () => {
      let seen = 0;
      while (seen < background.length) {
        const batch = background.slice(seen);
        seen = background.length;
        await Promise.all(batch);
      }
    },
  };
};

export const createTestGatewayServices = (
  overrides: Partial<CreateGatewayServicesOptions> = {},
): { readonly repo: InMemoryRepo; readonly apiKey: ApiKey; readonly services: GatewayServices } => {
  const repo = overrides.repo instanceof InMemoryRepo ? overrides.repo : new InMemoryRepo();
  const apiKey = overrides.apiKey ?? buildTestApiKey();
  const services = createGatewayServices({
    repo,
    apiKey,
    subject: overrides.subject ?? testAdminSubject,
    runtimeLocation: overrides.runtimeLocation ?? 'TEST',
    ...overrides,
  });
  return { repo, apiKey, services };
};
