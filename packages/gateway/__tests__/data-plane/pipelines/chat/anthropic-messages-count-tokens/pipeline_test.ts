import { describe, expect, test } from 'vitest';

import { createAnthropicMessagesCountTokensBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/body.ts';
import { createAnthropicMessagesCountTokensHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/http.ts';
import { createGeminiGenerateContentCountTokensBodyPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/body.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import { createTestHostScope, stubUpstreamModel } from '@floway-dev/test-utils';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const emptyDefaultFlags = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeUpstreamRecord = (id: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
});

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_anth_ct',
    userId: 1,
    name: 'anth-ct-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: true },
};

const makeServices = (
  repo: InMemoryRepo,
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): GatewayServices => createGatewayServices({
  auth: testAuth,
  repo,
  runtimeLocation: 'TEST',
  plugins,
  serverSecret: '00'.repeat(32),
});

describe('anthropicMessagesCountTokens pipeline', () => {
  test('serves native Anthropic count_tokens without mounting computeUsage and consumes usageModelKey', async () => {
    const repo = new InMemoryRepo();
    await repo.upstreams.insertAtEnd({
      upstream: makeUpstreamRecord('up_anth_ct'),
      modelsWrite: {
        models: [{
          source: 'auto',
          model: stubUpstreamModel({
            id: 'claude-sonnet-4-5',
            upstreamModelId: 'claude-sonnet-4-5',
            kind: 'chat',
            endpoints: { anthropicMessages: {} },
          }),
        }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const anthSpace = upstreamOperationFacts<'anthropicMessagesCountTokens'>();
    const plugin: UpstreamPlugin = {
      kind: 'custom',
      defaultFlags: emptyDefaultFlags,
      pipelines: {
        anthropicMessagesCountTokens: anthSpace.compose('fake:custom:anth-ct', {
          entry: upstreamEntrySlots<'anthropicMessagesCountTokens'>(),
          exit: upstreamExitSlots<'anthropicMessagesCountTokens'>(),
          stages: [],
          ending: anthSpace.defineStage({
            name: 'fake:custom:anth-ct-stage',
            request: { needs: upstreamEntrySlots<'anthropicMessagesCountTokens'>() },
            return: {
              provides: {
                http: required<HttpResponseFact | null>(),
                outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
                usageModelKey: optional<string>(),
              },
            },
            execute: async () => ({
              http: { status: 200, headers: [], body: null, startedAt: 10 },
              outcome: { kind: 'result', value: { input_tokens: 99 } },
              usageModelKey: 'consumed-by-count-tokens',
            }),
          }),
        }),
      },
      getModels: async () => [],
    };
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([['custom', plugin]]);

    const countTokensTargets = {
      anthropicMessagesCountTokens: () => anthBody,
      geminiGenerateContentCountTokens: () => gemBody,
    };
    const anthBody = createAnthropicMessagesCountTokensBodyPipeline({ plugins, countTokensTargets });
    const gemBody = createGeminiGenerateContentCountTokensBodyPipeline({ plugins, countTokensTargets });
    const entry = asEntry(createAnthropicMessagesCountTokensHttpPipeline({ body: () => anthBody }));

    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/messages/count_tokens',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hello' }],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(JSON.parse(decoder.decode(answer.http!.body as Uint8Array))).toEqual({ input_tokens: 99 });
    expect(answer.usage).toBeUndefined();

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
    expect(await repo.usage.listAll()).toEqual([]);
  });

  test('translates Anthropic count_tokens to Gemini countTokens when only Gemini endpoint is available', async () => {
    const repo = new InMemoryRepo();
    await repo.upstreams.insertAtEnd({
      upstream: makeUpstreamRecord('up_gem_ct'),
      modelsWrite: {
        models: [{
          source: 'auto',
          model: stubUpstreamModel({
            id: 'gemini-2.5-pro',
            upstreamModelId: 'gemini-2.5-pro',
            kind: 'chat',
            endpoints: { geminiGenerateContent: {} },
          }),
        }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const gemSpace = upstreamOperationFacts<'geminiGenerateContentCountTokens'>();
    const plugin: UpstreamPlugin = {
      kind: 'custom',
      defaultFlags: emptyDefaultFlags,
      pipelines: {
        geminiGenerateContentCountTokens: gemSpace.compose('fake:custom:gem-ct', {
          entry: upstreamEntrySlots<'geminiGenerateContentCountTokens'>(),
          exit: upstreamExitSlots<'geminiGenerateContentCountTokens'>(),
          stages: [],
          ending: gemSpace.defineStage({
            name: 'fake:custom:gem-ct-stage',
            request: { needs: upstreamEntrySlots<'geminiGenerateContentCountTokens'>() },
            return: {
              provides: {
                http: required<HttpResponseFact | null>(),
                outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
                usageModelKey: optional<string>(),
              },
            },
            execute: async () => ({
              http: { status: 200, headers: [], body: null, startedAt: 10 },
              outcome: { kind: 'result', value: { totalTokens: 61 } },
            }),
          }),
        }),
      },
      getModels: async () => [],
    };
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([['custom', plugin]]);

    const countTokensTargets = {
      anthropicMessagesCountTokens: () => anthBody,
      geminiGenerateContentCountTokens: () => gemBody,
    };
    const anthBody = createAnthropicMessagesCountTokensBodyPipeline({ plugins, countTokensTargets });
    const gemBody = createGeminiGenerateContentCountTokensBodyPipeline({ plugins, countTokensTargets });
    const entry = asEntry(createAnthropicMessagesCountTokensHttpPipeline({ body: () => anthBody }));

    const { host, settle, errors } = createTestHostScope();
    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/messages/count_tokens',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hello' }],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(JSON.parse(decoder.decode(answer.http!.body as Uint8Array))).toEqual({ input_tokens: 61 });
    expect(answer.usage).toBeUndefined();

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });
});
