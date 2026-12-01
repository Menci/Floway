import { describe, expect, it } from 'vitest';

import type { ModelCandidate } from '../../../../../src/data-plane/models/resolution.ts';
import { chatOperationFacts } from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import {
  AffinityCodec,
  affinityIdentityForCandidate,
  defineAffinityRequest,
  projectOptionalAffinityBlob,
  selectAffinityCandidates,
} from '../../../../../src/data-plane/pipelines/chat/common/lib/affinity.ts';
import {
  openaiChatCompletionsInputProtocolError,
} from '../../../../../src/data-plane/pipelines/chat/common/lib/protocol-errors.ts';
import {
  applyAnthropicMessagesRoleCompatibility,
  applyGeminiGenerateContentRoleCompatibility,
  applyOpenAIChatCompletionsRoleCompatibility,
  applyOpenAIResponsesRoleCompatibility,
} from '../../../../../src/data-plane/pipelines/chat/common/lib/role-compatibility.ts';
import {
  createAnthropicMessagesCompletenessValidator,
  createGeminiGenerateContentCompletenessValidator,
  createOpenAIChatCompletionsCompletenessValidator,
  createOpenAIResponsesCompletenessValidator,
} from '../../../../../src/data-plane/pipelines/chat/common/lib/stream-completeness.ts';
import { createStreamCompletenessStage } from '../../../../../src/data-plane/pipelines/chat/common/stages/stream-completeness.ts';
import { createPairwiseTranslateStage } from '../../../../../src/data-plane/pipelines/chat/common/stages/translate.ts';
import {
  gatewayOperationFacts,
  type ChatTargetApi,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { telemetryModelIdentity } from '../../../../../src/data-plane/pipelines/common/lib/usage.ts';
import { createGatewayServices } from '../../../../../src/data-plane/pipelines/common/services.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload, GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  toUpstreamSnapshot,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up-default',
  kind: 'custom',
  name: 'Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl: 'https://custom.test', apiKey: '', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const SERVER_SECRET = 'cd'.repeat(32);

const makeCandidate = (id: string, modelId = 'claude-3-7-sonnet'): ModelCandidate => ({
  upstream: toUpstreamSnapshot(buildCustomUpstreamRecord({ id, name: id })),
  model: {
    id: modelId,
    upstreamModelId: modelId,
    limits: {},
    kind: 'chat',
    endpoints: { anthropicMessages: {}, openaiChatCompletions: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    enabledFlags: [],
  },
});

const makeServices = (repo: InMemoryRepo) => createGatewayServices({
  repo,
  runtimeLocation: 'TEST',
  plugins: {} as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
  serverSecret: SERVER_SECRET,
  fetcher: async () => async () => new Response('ok'),
  unwrappedFetcher: async () => async () => new Response('ok'),
});

describe('createPairwiseTranslateStage', () => {
  it('translates direct protocol events across fact spaces, preserves open-set usage, handles upstream Err without sentinel throws, and rewrites upstream errors', async () => {
    const repo = new InMemoryRepo();
    const targetSpace = chatOperationFacts<'anthropicMessages'>();
    const sourceSpace = chatOperationFacts<'openaiChatCompletions'>();

    type TargetMode = 'stream-ok' | 'stream-err' | 'upstream-error' | 'upstream-string-error';
    let targetMode: TargetMode = 'stream-ok';
    let stringErrorReply = false;
    let seenTargetApi: ChatTargetApi | undefined;

    const targetPipeline = targetSpace.compose('target-anthropic', {
      entry: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
        targetApi: required<ChatTargetApi>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: targetSpace.defineStage({
        name: 'anthropic-stub',
        request: {
          needs: {
            candidate: required<ModelCandidate>(),
            payload: required<UpstreamPayload<'anthropicMessages'>>(),
            targetApi: required<ChatTargetApi>(),
          },
        },
        return: {
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
            usage: required<Deferred<readonly UsageEntry[]>>(),
          },
        },
        execute: async (facts, scope) => {
          seenTargetApi = facts.targetApi;
          const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [{
            modelIdentity: telemetryModelIdentity(facts.candidate),
            billableUsage: { input: 12, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 7 },
          }]);
          if (targetMode === 'upstream-error' || targetMode === 'upstream-string-error') {
            return {
              http: { status: 400, headers: [], body: null, startedAt: performance.now() },
              outcome: { kind: 'error', error: { source: 'upstream', status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } } } },
              usage,
            };
          }
          const stream = scope.createStream<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield {
              ok: true,
              value: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'hello' },
              } as AnthropicMessagesStreamEventEx,
            };
            if (targetMode === 'stream-err') {
              yield { ok: false, error: { kind: 'protocol', cause: new Error('overloaded mid-stream') } };
              return;
            }
            yield { ok: true, value: { type: 'message_stop' } as AnthropicMessagesStreamEventEx };
          });
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: { kind: 'stream', stream },
            usage,
          };
        },
      }),
    });

    const translateStage = createPairwiseTranslateStage({
      sourceOp: 'openaiChatCompletions',
      targetOp: 'anthropicMessages',
      targetApi: 'anthropicMessages',
      translate: async payload => {
        if (payload.messages.length === 0) {
          return { type: 'input-error', message: 'messages must not be empty', param: 'messages' };
        }
        return {
          type: 'trip',
          target: {
            body: { model: payload.model, max_tokens: 128, messages: [{ role: 'user', content: 'hi' }] },
            anthropicBeta: [],
          },
          async *events(targetEvents) {
            let sawStop = false;
            for await (const event of targetEvents) {
              if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                yield {
                  id: 'chatcmpl-t',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: payload.model,
                  choices: [{ index: 0, delta: { content: event.delta.text }, finish_reason: null }],
                };
              } else if (event.type === 'message_stop') {
                sawStop = true;
                yield {
                  id: 'chatcmpl-t',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: payload.model,
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                };
              }
            }
            // Mirrors real translators whose EOF check throws if the input ends
            // early: translateEventStream must surface the upstream Err instead.
            if (!sawStop) throw new Error('missing message_stop');
          },
          error: (status, headers) => ({
            status,
            headers,
            body: stringErrorReply
              ? 'plain rewritten error text'
              : { error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'rewritten prompt too long' } },
          }),
        };
      },
      onInputError: openaiChatCompletionsInputProtocolError,
    });

    const entry = asEntry(sourceSpace.compose('translate-entry', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [],
      ending: translateStage,
      targets: { target: targetPipeline },
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const services = makeServices(repo);
    const candidate = makeCandidate('up-anth');
    const user = (await repo.users.getById(1))!;
    const auth: GatewayAuth = {
      user,
      apiKey: {
        id: 'k1',
        userId: user.id,
        name: 'test',
        key: 'sk-test-key',
        serverSecret: SERVER_SECRET,
        createdAt: '2026-01-01T00:00:00.000Z',
        upstreamIds: null,
        randomizeUpstreams: false,
        deletedAt: null,
        dumpRetentionSeconds: null,
        openaiResponsesRetentionSeconds: 0,
      },
    };
    const baseEntry = {
      'http.headers': [] as HttpHeaders,
      auth,
      requestedModel: 'claude-3-7-sonnet',
      candidate,
    };

    // 1. Streaming success: events translated directly, targetApi stamped, usage preserved.
    targetMode = 'stream-ok';
    const call1 = host.run(entry, {
      ...baseEntry,
      payload: { model: 'claude-3-7-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    }, { services });
    const ans1 = await call1;
    expect(seenTargetApi).toBe('anthropicMessages');
    expect(ans1.selectedCandidate?.targetApi).toBe('anthropicMessages');
    expect(ans1.outcome.kind).toBe('stream');
    if (ans1.outcome.kind === 'stream') {
      const received: OpenAIChatCompletionsStreamEvent[] = [];
      for await (const item of host.read(ans1.outcome.stream)) {
        expect(item.ok).toBe(true);
        if (item.ok) received.push(item.value);
      }
      expect(received.map(c => c.choices[0]?.delta?.content ?? c.choices[0]?.finish_reason)).toEqual(['hello', 'stop']);
    }
    const usage1 = await host.read(ans1.usage!);
    expect(usage1[0]?.billableUsage?.output).toBe(7);
    host.discard(call1);

    // 2. Upstream Err terminates cleanly with upstream Err (suppressing translator EOF throw).
    targetMode = 'stream-err';
    const call2 = host.run(entry, {
      ...baseEntry,
      payload: { model: 'claude-3-7-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    }, { services });
    const ans2 = await call2;
    expect(ans2.outcome.kind).toBe('stream');
    if (ans2.outcome.kind === 'stream') {
      const items = [];
      for await (const item of host.read(ans2.outcome.stream)) items.push(item);
      expect(items).toHaveLength(2);
      expect(items[0]?.ok).toBe(true);
      expect(items[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
    }
    host.discard(call2);

    // 3. Upstream error rewritten via trip.error (object and verbatim string bodies).
    targetMode = 'upstream-error';
    stringErrorReply = false;
    const call3 = host.run(entry, {
      ...baseEntry,
      payload: { model: 'claude-3-7-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    }, { services });
    const ans3 = await call3;
    expect(ans3.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'upstream', status: 400, body: { error: { code: 'context_length_exceeded' } } },
    });
    host.discard(call3);

    targetMode = 'upstream-string-error';
    stringErrorReply = true;
    const call3b = host.run(entry, {
      ...baseEntry,
      payload: { model: 'claude-3-7-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    }, { services });
    const ans3b = await call3b;
    expect(ans3b.outcome).toEqual({
      kind: 'error',
      error: { source: 'upstream', status: 400, headers: [], body: 'plain rewritten error text' },
    });
    stringErrorReply = false;
    host.discard(call3b);

    // 4. TranslateInputError short-circuits locally without dialing target.
    const call4 = host.run(entry, {
      ...baseEntry,
      payload: { model: 'claude-3-7-sonnet', messages: [] },
    }, { services });
    const ans4 = await call4;
    expect(ans4.http).toBeNull();
    expect(ans4.outcome).toMatchObject({ kind: 'error', error: { source: 'local', status: 400 } });
    expect(ans4.usage).toBeUndefined();
    host.discard(call4);

    host.close();
  });
});

describe('role-compatibility (#799 rewrite-all-system-to-user)', () => {
  it('rewrites top-level and inline system roles across all four chat protocols', () => {
    const anthropic = applyAnthropicMessagesRoleCompatibility({
      model: 'claude',
      max_tokens: 100,
      system: 'top system',
      messages: [
        { role: 'system', content: 'mid system' },
        { role: 'user', content: 'hello' },
      ],
    } as AnthropicMessagesPayload, ['rewrite-all-system-to-user']);
    expect(anthropic.system).toBe('');
    expect(anthropic.messages).toEqual([
      { role: 'user', content: 'top system' },
      { role: 'user', content: 'mid system' },
      { role: 'user', content: 'hello' },
    ]);

    const gemini = applyGeminiGenerateContentRoleCompatibility({
      systemInstruction: { parts: [{ text: 'be nice' }] },
      contents: [
        { role: 'developer', parts: [{ text: 'dev note' }] },
        { role: 'user', parts: [{ text: 'hi' }] },
      ],
    } as GeminiGenerateContentPayload, ['rewrite-all-system-to-user']);
    expect(gemini.systemInstruction).toEqual({ parts: [{ text: '' }] });
    expect(gemini.contents.map(c => c.role)).toEqual(['user', 'user', 'user']);

    const chatCompletions = applyOpenAIChatCompletionsRoleCompatibility({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'developer', content: 'dev' },
        { role: 'user', content: 'hi' },
      ],
    } as OpenAIChatCompletionsPayloadEx, ['rewrite-all-system-to-user']);
    expect(chatCompletions.messages).toEqual([
      { role: 'system', content: '' },
      { role: 'user', content: 'sys' },
      { role: 'user', content: 'dev' },
      { role: 'user', content: 'hi' },
    ]);

    const responses = applyOpenAIResponsesRoleCompatibility({
      model: 'gpt-4o',
      instructions: 'inst',
      input: [
        { type: 'message', role: 'developer', content: 'dev' },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    } as CanonicalOpenAIResponsesPayload, ['rewrite-all-system-to-user']);
    expect(responses.instructions).toBe('');
    expect(responses.input).toEqual([
      { type: 'message', role: 'user', content: 'inst' },
      { type: 'message', role: 'user', content: 'dev' },
      { type: 'message', role: 'user', content: 'hi' },
    ]);
  });
});

describe('stream-completeness stage & validators', () => {
  it('emits terminal ProtocolDecodeError when stream truncates before terminal completion, and passes complete streams including trailing usage chunks', async () => {
    const repo = new InMemoryRepo();
    const space = gatewayOperationFacts<'openaiChatCompletions'>();

    let complete = false;
    const entry = asEntry(space.compose('completeness-test', {
      entry: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() },
      exit: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      stages: [
        createStreamCompletenessStage<'openaiChatCompletions'>({
          createValidator: payload => createOpenAIChatCompletionsCompletenessValidator(
            typeof payload.n === 'number' ? payload.n : 1,
          ),
        }),
      ],
      ending: space.defineStage({
        name: 'emit',
        request: { needs: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() } },
        return: { provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() } },
        execute: async (_facts, scope) => ({
          outcome: {
            kind: 'stream',
            stream: scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
              yield {
                ok: true,
                value: {
                  id: 'c1',
                  object: 'chat.completion.chunk',
                  created: 1,
                  model: 'gpt-4o',
                  choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: complete ? 'stop' : null }],
                },
              };
              if (complete) {
                yield {
                  ok: true,
                  value: {
                    id: 'c1',
                    object: 'chat.completion.chunk',
                    created: 1,
                    model: 'gpt-4o',
                    choices: [],
                    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
                  },
                };
              }
            }),
          },
        }),
      }),
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const services = makeServices(repo);

    complete = false;
    const callTruncated = host.run(entry, { payload: { model: 'gpt-4o', messages: [] } }, { services });
    const ansTruncated = await callTruncated;
    if (ansTruncated.outcome.kind === 'stream') {
      const items = [];
      for await (const item of host.read(ansTruncated.outcome.stream)) items.push(item);
      expect(items).toHaveLength(2);
      expect(items[1]).toMatchObject({ ok: false, error: { kind: 'protocol' } });
    }
    host.discard(callTruncated);

    complete = true;
    const callComplete = host.run(entry, { payload: { model: 'gpt-4o', messages: [] } }, { services });
    const ansComplete = await callComplete;
    if (ansComplete.outcome.kind === 'stream') {
      const items = [];
      for await (const item of host.read(ansComplete.outcome.stream)) items.push(item);
      expect(items).toHaveLength(2);
      expect(items.every(i => i.ok)).toBe(true);
    }
    host.discard(callComplete);
    host.close();

    // Spot-check the other 3 protocol validators.
    const anth = createAnthropicMessagesCompletenessValidator();
    expect(anth.isComplete()).toBe(false);
    anth.observe({ type: 'message_stop' } as AnthropicMessagesStreamEventEx);
    expect(anth.isComplete()).toBe(true);

    const gem = createGeminiGenerateContentCompletenessValidator();
    expect(gem.isComplete()).toBe(false);
    gem.observe({ candidates: [{ index: 0, finishReason: 'STOP' }] } as GeminiGenerateContentStreamEvent);
    expect(gem.isComplete()).toBe(true);

    const resp = createOpenAIResponsesCompletenessValidator();
    expect(resp.isComplete()).toBe(false);
    resp.observe({ type: 'response.completed' } as OpenAIResponsesStreamEventEx);
    expect(resp.isComplete()).toBe(true);
  });
});

describe('affinity carrier & candidate selection', () => {
  it('wraps/unwraps opaque blobs and orders preferred > compatible > degrading candidates immediately', async () => {
    const codec = new AffinityCodec(SERVER_SECRET);
    const c1 = makeCandidate('up-1', 'model-a');
    const c2 = makeCandidate('up-2', 'model-a');

    const wrapped = await codec.wrap('sig-opaque-value', affinityIdentityForCandidate(c2), 'test-domain');
    const decoded = await codec.unwrap(wrapped, 'test-domain');
    expect(decoded.kind).toBe('owned');

    const analysis = defineAffinityRequest<string>([], candidate => {
      const proj = projectOptionalAffinityBlob(decoded, candidate);
      return {
        kind: 'accepted',
        degrades: proj.kind === 'remove' && proj.degrades,
        preferred: proj.preferred,
        materialize: () => (proj.kind === 'preserve' ? proj.value : 'stripped'),
      };
    });

    const selected = selectAffinityCandidates([c1, c2], analysis);
    expect('candidates' in selected).toBe(true);
    if ('candidates' in selected) {
      expect(selected.candidates.map(c => c.upstream.id)).toEqual(['up-2', 'up-1']);
      expect(selected.payloadFor(c2)).toBe('sig-opaque-value');
      expect(selected.payloadFor(c1)).toBe('stripped');
    }
  });
});
