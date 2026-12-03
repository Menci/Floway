import {
  composeUpstreamPipeline,
  createHeaderFilterStage,
  createParseResponseStage,
  createUpstreamDialStage,
  defaultParseResponseConfig,
  httpTerminal,
  upstreamBaseFacts,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamPlugin,
  type UpstreamResult,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamItem,
} from '../src/index.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { Deferred, ManagedStream } from '@floway-dev/pipeline';
import type { JsonObject, ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAIResponsesCompactionResultEx } from '@floway-dev/protocols/openai-responses';

// Generic <Op> stage factory constructs all 3 UpstreamOutcome<Op> arms directly
// with zero identity `toOutcome` callbacks and zero type casts.
export const verifyGenericOpOutcomeConstruction = <Op extends UpstreamOperation>(
  stream: ManagedStream<UpstreamStreamItem<Op>, ProtocolStreamError<HttpStreamError>>,
  value: UpstreamResult<Op>,
  error: ProtocolError,
) => {
  const space = upstreamOperationFacts<Op>();

  const stage = space.defineStage({
    name: 'generic-op-factory',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
    execute: async ({ model }) => {
      if (model.id === 'stream') {
        const outcome: UpstreamOutcome<Op> = { kind: 'stream', stream };
        return { http: null, outcome };
      }
      if (model.id === 'result') {
        const outcome: UpstreamOutcome<Op> = { kind: 'result', value };
        return { http: null, outcome };
      }
      const outcome: UpstreamOutcome<Op> = { kind: 'error', error };
      return { http: null, outcome };
    },
  });

  const pipeline: UpstreamPipeline<Op> = space.compose('generic-op-pipeline', {
    entry: upstreamEntrySlots<Op>(),
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
    },
    stages: [],
    ending: stage,
  });

  return pipeline;
};

// Verify UpstreamPipeline covariant closed keys (out IK, out OK):
// - omitting usageModelKey, optional usageModelKey, required usageModelKey all pass
// - reading a subset of entry keys passes
// - private extended space keys consumed before exit pass
// - leaking an undeclared exit key or declaring an extra entry key is rejected
export const verifyUpstreamPipelineCovariantClosedKeys = (): void => {
  const space = upstreamOperationFacts<'openaiEmbeddings'>();

  const omittedUsageKey: UpstreamPipeline<'openaiEmbeddings'> = space.compose('omit-usage-key', {
    entry: {
      model: required<UpstreamModel>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [],
    ending: space.defineStage({
      name: 'omit-usage-end',
      request: {
        needs: {
          model: required<UpstreamModel>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        },
      },
      execute: async () => ({
        http: null,
        outcome: { kind: 'result', value: { data: [] } },
      }),
    }),
  });

  const optionalUsageKey: UpstreamPipeline<'openaiEmbeddings'> = space.compose('opt-usage-key', {
    entry: upstreamEntrySlots<'openaiEmbeddings'>(),
    exit: upstreamExitSlots<'openaiEmbeddings'>(),
    stages: [],
    ending: space.defineStage({
      name: 'opt-usage-end',
      request: { needs: upstreamEntrySlots<'openaiEmbeddings'>() },
      return: { provides: upstreamExitSlots<'openaiEmbeddings'>() },
      execute: async () => ({
        http: null,
        outcome: { kind: 'result', value: { data: [] } },
      }),
    }),
  });

  const requiredUsageKey: UpstreamPipeline<'openaiEmbeddings'> = space.compose('req-usage-key', {
    entry: upstreamEntrySlots<'openaiEmbeddings'>(),
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      usageModelKey: required<string>(),
    },
    stages: [],
    ending: space.defineStage({
      name: 'req-usage-end',
      request: { needs: upstreamEntrySlots<'openaiEmbeddings'>() },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          usageModelKey: required<string>(),
        },
      },
      execute: async ({ model }) => ({
        http: null,
        outcome: { kind: 'result', value: { data: [] } },
        usageModelKey: model.upstreamModelId,
      }),
    }),
  });

  // Private provider space extended from upstreamOperationFacts: private keys stay internal.
  const privateSpace = space.extend<{ readonly privateToken: string }, { readonly privateTag: number }>();
  const privatePipeline: UpstreamPipeline<'openaiEmbeddings'> = privateSpace.compose('private-extended', {
    entry: upstreamEntrySlots<'openaiEmbeddings'>(),
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [
      privateSpace.defineStage({
        name: 'attach-private',
        through: {
          request: {
            provides: { privateToken: required<string>() },
          },
          response: {
            needs: { privateTag: required<number>() },
            consumes: ['privateTag'],
          },
        },
        execute: async (facts, scope) => {
          const { privateTag: _, ...rest } = await scope.next({ ...facts, privateToken: 'tok' });
          return rest;
        },
      }),
    ],
    ending: privateSpace.defineStage({
      name: 'private-end',
      request: {
        needs: {
          ...upstreamEntrySlots<'openaiEmbeddings'>(),
          privateToken: required<string>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          privateTag: required<number>(),
        },
      },
      execute: async () => ({
        http: null,
        outcome: { kind: 'result', value: { data: [] } },
        privateTag: 1,
      }),
    }),
  });

  // Leaked private exit key is rejected by covariant closed OK.
  const leakingPipeline = privateSpace.compose('leaking-exit', {
    entry: upstreamEntrySlots<'openaiEmbeddings'>(),
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      privateTag: required<number>(),
    },
    stages: [],
    ending: privateSpace.defineStage({
      name: 'leaking-end',
      request: { needs: upstreamEntrySlots<'openaiEmbeddings'>() },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          privateTag: required<number>(),
        },
      },
      execute: async () => ({
        http: null,
        outcome: { kind: 'result', value: { data: [] } },
        privateTag: 1,
      }),
    }),
  });

  // @ts-expect-error Private exit key `privateTag` must not leak through UpstreamPipeline.
  const _badExit: UpstreamPipeline<'openaiEmbeddings'> = leakingPipeline;

  // Undeclared entry key (even optional) is rejected by covariant closed IK.
  const extraEntryPipeline = privateSpace.compose('extra-entry', {
    entry: {
      ...upstreamEntrySlots<'openaiEmbeddings'>(),
      privateToken: optional<string>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [],
    ending: privateSpace.defineStage({
      name: 'extra-entry-end',
      request: {
        needs: {
          ...upstreamEntrySlots<'openaiEmbeddings'>(),
          privateToken: optional<string>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        },
      },
      execute: async () => ({
        http: null,
        outcome: { kind: 'result', value: { data: [] } },
      }),
    }),
  });

  // @ts-expect-error Extra optional entry key `privateToken` must not widen UpstreamPipeline entry.
  const _badEntry: UpstreamPipeline<'openaiEmbeddings'> = extraEntryPipeline;

  void omittedUsageKey;
  void optionalUsageKey;
  void requiredUsageKey;
  void privatePipeline;
  void _badExit;
  void _badEntry;
};

export const verifyCompositeHandlesAndSharedStages = (): void => {
  // Extended space can declare additional nested boolean-tree handle paths and inherits base handles.
  upstreamBaseFacts.extend<object, { readonly extra: { readonly def: Deferred<number> } }>({
    handles: {
      response: {
        extra: { def: true },
        'http.result': { value: { body: true } },
        http: { body: true },
      },
    },
  });

  upstreamBaseFacts.extend<object, { readonly plain: { readonly count: number } }>({
    handles: {
      response: {
        // @ts-expect-error Non-handle leaf path is rejected on extended upstreamBaseFacts.
        plain: { count: true },
      },
    },
  });

  // Shared stages compose cleanly across base and operation spaces.
  const chatSpace = upstreamOperationFacts<'openaiChatCompletions'>();
  const chatDial = createUpstreamDialStage<'openaiChatCompletions'>({
    prepare: ({ model }) => ({
      ok: true,
      value: { url: `https://example.test/${model.upstreamModelId}`, headers: [], body: null },
    }),
    parse: defaultParseResponseConfig('openaiChatCompletions'),
  });
  const chatPipeline: UpstreamPipeline<'openaiChatCompletions'> = chatSpace.compose('chat-composed', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: upstreamExitSlots<'openaiChatCompletions'>(),
    stages: [createHeaderFilterStage(['x-request-id']), chatDial],
    ending: httpTerminal,
  });

  // Table-driven composeUpstreamPipeline satisfies both ComposedPipeline (asEntry) and UpstreamPipeline<Op>.
  const composedRerank = composeUpstreamPipeline({
    name: 'custom:rerank',
    op: 'rerank',
    allowlist: ['x-request-id'],
    prepare: () => ({ ok: true, value: { url: 'https://example.test/rerank', headers: [], body: null } }),
  });
  const rerankPipeline: UpstreamPipeline<'rerank'> = composedRerank;
  const rerankEntry = asEntry(composedRerank);

  // Standalone createParseResponseStage composes cleanly for stream-only and dual-mode ops.
  const standaloneParseStreamOnly = createParseResponseStage<'openaiChatCompletions'>(
    defaultParseResponseConfig('openaiChatCompletions'),
  );
  const standaloneParseResponse = createParseResponseStage<'openaiCompletions'>(
    defaultParseResponseConfig('openaiCompletions'),
  );

  // @ts-expect-error ParseResponseConfig requires at least decodeStream or decodeScalar.
  createParseResponseStage<'openaiEmbeddings'>({});

  // Verify exact scalar result types for key operations.
  const checkRerankResult = (v: UpstreamResult<'rerank'>): Uint8Array => v;
  const checkDecisionResult = (v: UpstreamResult<'decision'>): Uint8Array => v;
  const checkAudioResult = (v: UpstreamResult<'openaiAudioTranscriptions'>): Uint8Array => v;
  const checkAlphaResult = (v: UpstreamResult<'alphaSearch'>): JsonObject => v;
  const checkCompactResult = (v: UpstreamResult<'openaiResponsesCompact'>): OpenAIResponsesCompactionResultEx => v;

  // Verify UpstreamPlugin accepts partial pipelines and optional runScheduledTask.
  const plugin: UpstreamPlugin = {
    kind: 'custom',
    defaultFlags: {} as UpstreamPlugin['defaultFlags'],
    pipelines: {
      openaiChatCompletions: chatPipeline,
      rerank: rerankPipeline,
    },
    getModels: async (_record, { fetcher, repo }) => {
      const _check: { fetcher: UpstreamServices['fetcher'] extends (...args: never[]) => Promise<infer F> ? F : never; repo: UpstreamServices['repo'] } = { fetcher, repo };
      void _check;
      return [];
    },
  };

  void rerankEntry;
  void standaloneParseStreamOnly;
  void standaloneParseResponse;
  void checkRerankResult;
  void checkDecisionResult;
  void checkAudioResult;
  void checkAlphaResult;
  void checkCompactResult;
  void plugin;
};
