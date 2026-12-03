import { describe, expect, test, vi } from 'vitest';

import {
  collectOpenAIResponsesCompactionTurn,
  isOpenAIResponsesCompactShimItem,
  runOpenAIResponsesCompactionDecrypt,
  runOpenAIResponsesCompactionShim,
  type OpenAIResponsesChildAnswer,
} from '../../../../../../src/data-plane/pipelines/chat/common/lib/compact.ts';
import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../../src/data-plane/pipelines/common/services.ts';
import { InMemoryRepo } from '../../../../../repo/memory.ts';
import {
  asEntry,
  createHostScope,
  defineFacts,
  required,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/test-utils';

const testAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_compact_test',
    userId: 1,
    name: 'compact-test',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'tester', isAdmin: false },
};

const makeServices = (): GatewayServices => createGatewayServices({
  auth: testAuth,
  repo: new InMemoryRepo(),
  runtimeLocation: 'TEST',
  plugins: new Map(),
  serverSecret: '00'.repeat(32),
});

const makeResponse = (text: string, inputTokens = 10, outputTokens = 5): OpenAIResponsesResultEx => ({
  id: 'resp_turn',
  object: 'response',
  created_at: 1,
  model: 'gpt-5',
  status: 'completed',
  incomplete_details: null,
  error: null,
  output: text.length > 0
    ? [{
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      }]
    : [],
  usage: {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
  },
});

const makeScope = () => {
  const controller = new AbortController();
  const abortedCalls: Promise<unknown>[] = [];
  const discardedCount = { value: 0 };
  const log = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Parameters<typeof runOpenAIResponsesCompactionShim>[0]['scope']['log'];

  return {
    controller,
    abortedCalls,
    discardedCount,
    log,
    scope: {
      signal: controller.signal,
      log,
      read: <T>(handle: T) => handle as never,
      abort: (call: Promise<unknown>) => {
        abortedCalls.push(call);
        return {
          discard: () => { discardedCount.value += 1; },
        };
      },
    } as Parameters<typeof runOpenAIResponsesCompactionShim>[0]['scope'],
  };
};

const basePayload: CanonicalOpenAIResponsesPayload = {
  model: 'gpt-5',
  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'remember X' }] }],
};

describe('OpenAI Responses compaction orchestration', () => {
  test('cache-sharing first turn succeeds without retry and encodes a portable shim compaction item', async () => {
    const { scope } = makeScope();
    const turns: CanonicalOpenAIResponsesPayload[] = [];
    const result = await runOpenAIResponsesCompactionShim({
      payload: basePayload,
      scope,
      runTurn: async payload => {
        turns.push(payload);
        return {
          kind: 'ok',
          http: { status: 200, headers: [], body: null, startedAt: 1 },
          selectedCandidate: undefined,
          response: makeResponse('Summary: remember X'),
          usageEntries: [],
        };
      },
    });

    expect(turns).toHaveLength(1);
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.value.object).toBe('response.compaction');
    expect(result.value.output).toHaveLength(1);
    expect(isOpenAIResponsesCompactShimItem(result.value.output[0]!)).toBe(true);
  });

  test('retries once with the legacy system prompt on empty assistant text and returns 502 ProtocolError on double empty', async () => {
    const firstRetry = makeScope();
    let calls = 0;
    const recovered = await runOpenAIResponsesCompactionShim({
      payload: basePayload,
      scope: firstRetry.scope,
      runTurn: async () => {
        calls += 1;
        return {
          kind: 'ok',
          http: { status: 200, headers: [], body: null, startedAt: 1 },
          selectedCandidate: undefined,
          response: calls === 1 ? makeResponse('') : makeResponse('Recovered summary', 20, 8),
          usageEntries: [],
        };
      },
    });
    expect(calls).toBe(2);
    expect(recovered.kind).toBe('ok');
    if (recovered.kind === 'ok') {
      expect(recovered.value.usage?.input_tokens).toBe(30);
      expect(recovered.value.usage?.output_tokens).toBe(13);
    }

    const doubleEmpty = makeScope();
    const failed = await runOpenAIResponsesCompactionShim({
      payload: basePayload,
      scope: doubleEmpty.scope,
      runTurn: async () => ({
        kind: 'ok',
        http: { status: 200, headers: [], body: null, startedAt: 1 },
        selectedCandidate: undefined,
        response: makeResponse('   '),
        usageEntries: [],
      }),
    });
    expect(failed.kind).toBe('error');
    if (failed.kind === 'error') {
      expect(failed.error).toMatchObject({ source: 'upstream', status: 502 });
    }
  });

  test('decrypt replays native compaction items into portable shim format and returns 502 when no compaction item exists', async () => {
    const { scope } = makeScope();
    const decrypted = await runOpenAIResponsesCompactionDecrypt({
      model: 'gpt-5',
      nativeResult: {
        id: 'cmp_native',
        object: 'response.compaction' as const,
        output: [
          { type: 'compaction' as const, id: 'cmp_item_1', encrypted_content: 'opaque-ciphertext' },
        ],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
      nativeHttp: { status: 200, headers: [], body: null, startedAt: 1 },
      nativeSelectedCandidate: undefined,
      initialUsageEntries: [],
      scope,
      runReplayTurn: async () => ({
        kind: 'ok',
        http: { status: 200, headers: [], body: null, startedAt: 2 },
        selectedCandidate: undefined,
        response: makeResponse('Plaintext summary from replay', 12, 4),
        usageEntries: [],
      }),
    });

    expect(decrypted.kind).toBe('ok');
    if (decrypted.kind === 'ok') {
      expect(decrypted.value.output).toHaveLength(1);
      expect(isOpenAIResponsesCompactShimItem(decrypted.value.output[0]!)).toBe(true);
      expect(decrypted.value.usage?.total_tokens).toBe(23);
    }

    const missing = await runOpenAIResponsesCompactionDecrypt({
      model: 'gpt-5',
      nativeResult: {
        id: 'cmp_empty',
        object: 'response.compaction' as const,
        output: [],
      },
      nativeHttp: { status: 200, headers: [], body: null, startedAt: 1 },
      nativeSelectedCandidate: undefined,
      initialUsageEntries: [],
      scope,
      runReplayTurn: async () => { throw new Error('should not replay'); },
    });

    expect(missing.kind).toBe('error');
    if (missing.kind === 'error') {
      expect(missing.error).toMatchObject({ source: 'upstream', status: 502 });
    }
  });

  test('collectOpenAIResponsesCompactionTurn always calls scope.abort(call).discard() inside a real pipeline stage', async () => {
    type InnerResponse = {
      readonly http: OpenAIResponsesChildAnswer['http'];
      readonly outcome: OpenAIResponsesChildAnswer['outcome'];
      readonly selectedCandidate: NonNullable<OpenAIResponsesChildAnswer['selectedCandidate']>;
      readonly usage: NonNullable<OpenAIResponsesChildAnswer['usage']>;
    };
    const innerSpace = defineFacts<{ readonly run: true }, InnerResponse, GatewayServices>({
      handles: { response: { outcome: { stream: true } } },
    });
    const outerSpace = defineFacts<{ readonly run: true }, { readonly ok: boolean; readonly text: string }, GatewayServices>();
    let innerAborted = false;

    const innerEnding = innerSpace.defineStage({
      name: 'inner-turn',
      request: { needs: { run: required<true>() } },
      return: {
        provides: {
          http: required<InnerResponse['http']>(),
          outcome: required<InnerResponse['outcome']>(),
          selectedCandidate: required<InnerResponse['selectedCandidate']>(),
          usage: required<InnerResponse['usage']>(),
        },
      },
      execute: async (_facts, scope) => {
        scope.signal.addEventListener('abort', () => { innerAborted = true; });
        return {
          http: { status: 200, headers: [], body: null, startedAt: 1 },
          outcome: {
            kind: 'stream',
            stream: scope.createStream(async function* () {
              yield {
                ok: true,
                value: {
                  type: 'response.completed',
                  sequence_number: 0,
                  response: makeResponse('Collected from stream'),
                },
              };
            }),
          },
          selectedCandidate: {
            upstream: stubUpstreamSnapshot({ id: 'up_1' }),
            model: stubUpstreamModel({ id: 'gpt-5' }),
          },
          usage: scope.createDeferred(async () => []),
        };
      },
    });

    const innerPipeline = innerSpace.compose('test:compact-inner', {
      entry: { run: required<true>() },
      exit: {
        http: required<InnerResponse['http']>(),
        outcome: required<InnerResponse['outcome']>(),
        selectedCandidate: required<InnerResponse['selectedCandidate']>(),
        usage: required<InnerResponse['usage']>(),
      },
      stages: [],
      ending: innerEnding,
    });

    const outerEnding = outerSpace.defineStage({
      name: 'outer-compact',
      request: { needs: { run: required<true>() } },
      into: {
        turn: {
          target: innerSpace,
          response: {
            needs: {
              http: required<InnerResponse['http']>(),
              outcome: required<InnerResponse['outcome']>(),
              selectedCandidate: required<InnerResponse['selectedCandidate']>(),
              usage: required<InnerResponse['usage']>(),
            },
            provides: {
              ok: required<boolean>(),
              text: required<string>(),
            },
            consumes: ['http', 'outcome', 'selectedCandidate', 'usage'],
          },
        },
      },
      return: {
        provides: {
          ok: required<boolean>(),
          text: required<string>(),
        },
      },
      execute: async (facts, scope) => {
        const turn = await collectOpenAIResponsesCompactionTurn(scope.into.turn(facts), scope);
        if (turn.kind !== 'ok') return { ok: false, text: '' };
        const msg = turn.response.output[0];
        const text = msg?.type === 'message' && msg.content[0]?.type === 'output_text' ? msg.content[0].text : '';
        return { ok: true, text };
      },
    });

    const entry = asEntry(outerSpace.compose('test:compact-outer', {
      entry: { run: required<true>() },
      exit: { ok: required<boolean>(), text: required<string>() },
      stages: [],
      ending: outerEnding,
      targets: { turn: innerPipeline },
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => undefined });
    const call = host.run(entry, { run: true }, { services: makeServices() });
    const out = await call;
    expect(out).toEqual({ ok: true, text: 'Collected from stream' });
    expect(innerAborted).toBe(true);
    host.discard(call);
    host.close();
  });
});
