import type { UpstreamModel } from '../../src/model.ts';
import type { UpstreamOptionValues } from '../../src/options.ts';
import type { UpstreamServices } from '../../src/pipeline/space.ts';
import type { UpstreamSnapshot } from '../../src/record.ts';
import type { UpstreamRuntimeRepo } from '../../src/repo.ts';
import { directFetcher } from '@floway-dev/http';
import {
  compile,
  compose,
  createHostScope,
  type ExactKeySpec,
  type HostScope,
  type KeySpec,
  type PickSpec,
  type Pipeline,
  type Space,
  type SpaceTail,
} from '@floway-dev/pipeline';

export const stubUpstreamRuntimeRepo = (overrides: Partial<UpstreamRuntimeRepo> = {}): UpstreamRuntimeRepo => ({
  recordUpstreamMetric: overrides.recordUpstreamMetric ?? (async () => {}),
  upstreams: overrides.upstreams ?? {
    getById: async () => null,
    saveState: async () => {},
  },
});

export const stubUpstreamSnapshot = (overrides: Partial<UpstreamSnapshot> = {}): UpstreamSnapshot => ({
  id: 'test-upstream',
  kind: 'custom',
  version: 1,
  config: {},
  proxyFallbackList: [],
  ...overrides,
});

export const stubUpstreamServices = (overrides: Partial<UpstreamServices> = {}): UpstreamServices => ({
  http: overrides.http ?? { fetcher: () => directFetcher },
  repo: overrides.repo ?? stubUpstreamRuntimeRepo(),
  ...(overrides.responsesSession !== undefined ? { responsesSession: overrides.responsesSession } : {}),
});

const STUB_OPTIONS: UpstreamOptionValues = {
  anthropicMessagesStripBillingAttribution: false,
  anthropicMessagesWebSearch: 'native',
  disableReasoningOnForcedToolChoice: false,
  emptyToolsToolChoiceNone: false,
  inlineSystem: 'keep',
  instructionRole: 'preserve',
  openaiChatCompletionsCustomTools: 'native',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesCollaboration: 'native',
  openaiResponsesCompaction: 'native',
  openaiResponsesCustomTools: 'native',
  openaiResponsesImageGeneration: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: false,
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesStore: 'preserve',
  openaiResponsesWebSearch: 'native',
  streamItemSerialization: 'auto',
  stripPromptCacheKey: false,
  usageCachedTokensAccounting: 'auto',
  vendorDialect: 'standard',
};

export const stubUpstreamModel = (overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id: 'test-model',
  upstreamModelId: 'test-model',
  limits: {},
  kind: 'chat',
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  options: STUB_OPTIONS,
  ...overrides,
});

export interface RunPipelineOptions<Res> {
  readonly signal?: AbortSignal;
  readonly onResponse?: (response: Res, host: HostScope, cancel: () => void) => void | Promise<void>;
}

export interface RunPipelineResult<Res> {
  readonly response: Res;
  readonly background: readonly PromiseSettledResult<unknown>[];
}

export const runPipeline = async <Req, Res, S>(
  pipeline: Pipeline<Req, Res, S>,
  request: Req,
  services: S,
  options: RunPipelineOptions<Res> = {},
): Promise<RunPipelineResult<Res>> => {
  const compiled = compile(pipeline);
  const bgTasks: Promise<unknown>[] = [];
  const controller = new AbortController();
  const host = createHostScope({
    signal: options.signal ?? controller.signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });

  let call: Promise<Res> | null = null;
  let callCancelled = false;
  const cancelCall = (): void => {
    if (call !== null && !callCancelled) {
      callCancelled = true;
      host.cancel(call);
    }
  };
  let response!: Res;
  let completed = false;
  try {
    call = host.run(compiled, request, services);
    response = await call;
    if (options.onResponse !== undefined) await options.onResponse(response, host, cancelCall);
    completed = true;
  } finally {
    cancelCall();
    if (completed) {
      host.close();
    } else {
      try {
        host.close();
      } catch {
        // Preserve original error.
      }
    }
  }

  const background = await Promise.allSettled(bgTasks);
  return { response, background };
};

export const runTerminalStage = async <
  Req,
  Res,
  S,
  const ReqSpec extends ExactKeySpec<Req, ReqSpec>,
  const ResSpec extends ExactKeySpec<Res, ResSpec>,
>(options: {
  readonly space: Space<Req, Res, S>;
  readonly stage: SpaceTail<Req, Res, S>;
  readonly requestSpec: ReqSpec;
  readonly responseSpec: ResSpec;
  readonly request: PickSpec<Req, ReqSpec>;
  readonly services: S;
  readonly signal?: AbortSignal;
  readonly onResponse?: (response: PickSpec<Res, ResSpec>, host: HostScope, cancel: () => void) => void | Promise<void>;
}): Promise<RunPipelineResult<PickSpec<Res, ResSpec>>> => {
  const pipeline = compose({
    name: `test:${options.stage.name}`,
    spaces: [options.space as Space<any, any, S>],
    request: options.requestSpec as KeySpec<any>,
    response: options.responseSpec as KeySpec<any>,
    stages: [options.stage as SpaceTail<any, any, S>],
  }) as unknown as Pipeline<PickSpec<Req, ReqSpec>, PickSpec<Res, ResSpec>, S>;
  return await runPipeline(pipeline, options.request, options.services, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.onResponse === undefined ? {} : { onResponse: options.onResponse }),
  });
};
