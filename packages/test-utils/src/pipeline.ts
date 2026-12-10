import {
  compile,
  compose,
  createHostScope,
  defineSpace,
  defineTerminal,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type {
  HostScope,
  KeySpec,
  LogEntry,
  LogSink,
  OptionalSlot,
  PickSpec,
  Pipeline,
  RequiredSlot,
  Space,
  SpaceBranch,
  SpaceStep,
  SpaceTail,
  StageScope,
} from '@floway-dev/pipeline';

const CANARY_KEY = '__floway_stage_contract_canary__' as const;
type DynamicRecord = Record<string, unknown>;
type ExactSpec<T, Spec> = KeySpec<T> & {
  readonly [K in keyof Spec]?: K extends keyof T ? typeof required | typeof optional : never;
};

const toStageSlots = (spec: KeySpec<any>): Record<string, RequiredSlot<any> | OptionalSlot<any>> => {
  const slots: Record<string, RequiredSlot<any> | OptionalSlot<any>> = {};
  for (const [key, presence] of Object.entries(spec)) {
    if (presence === required) {
      slots[key] = required<any>();
    } else if (presence === optional) {
      slots[key] = optional<any>();
    } else {
      throw new Error(`Invalid presence marker for key "${key}"`);
    }
  }
  return slots;
};

export interface RunPipelineOptions<Res> {
  readonly signal?: AbortSignal;
  readonly onLog?: LogSink;
  readonly onResponse?: (response: Res, host: HostScope) => void | Promise<void>;
}

export interface StageContractResult<Res> {
  readonly response: Res;
  readonly logs: readonly LogEntry[];
  readonly background: readonly PromiseSettledResult<unknown>[];
}

export const runPipeline = async <Req, Res, S>(
  pipeline: Pipeline<Req, Res, S>,
  request: Req,
  services: S,
  options: RunPipelineOptions<Res> = {},
): Promise<StageContractResult<Res>> => {
  const compiled = compile(pipeline);
  const logs: LogEntry[] = [];
  const bgTasks: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: options.signal ?? new AbortController().signal,
    waitUntil: promise => { bgTasks.push(promise); },
    onLog: entryLog => {
      logs.push(entryLog);
      options.onLog?.(entryLog);
    },
  });

  let call: Promise<Res> | null = null;
  let response!: Res;
  let completed = false;
  try {
    call = host.run(compiled, request, services);
    response = await call;
    if (options.onResponse !== undefined) await options.onResponse(response, host);
    completed = true;
  } finally {
    if (call !== null) host.cancel(call);
    if (completed) {
      host.close();
    } else {
      try {
        host.close();
      } catch {
        // Preserve the original failure from the stage run or onResponse callback.
      }
    }
  }

  return { response, logs, background: await Promise.allSettled(bgTasks) };
};

const runContractWithCanaryStrip = async <Req, Res, S>(
  pipeline: Pipeline<any, any, S>,
  request: Req,
  services: S,
  options: RunPipelineOptions<Res>,
): Promise<StageContractResult<Res>> => {
  let cleanResponse!: Res;
  const result = await runPipeline(pipeline, request, services, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
    onResponse: async (raw, host) => {
      const { [CANARY_KEY]: _canary, ...clean } = raw as DynamicRecord;
      cleanResponse = clean as Res;
      if (options.onResponse !== undefined) await options.onResponse(cleanResponse, host);
    },
  });
  return { response: cleanResponse, logs: result.logs, background: result.background };
};

interface BaseContractOptions<Req, Res, S, ReqSpec extends KeySpec<Req>, ResSpec extends KeySpec<Res>> {
  readonly space: Space<Req, Res, S>;
  readonly requestSpec: ReqSpec;
  readonly responseSpec: ResSpec;
  readonly request: PickSpec<Req, ReqSpec>;
  readonly services: S;
  readonly signal?: AbortSignal;
  readonly onLog?: LogSink;
  readonly onResponse?: (response: PickSpec<Res, ResSpec>, host: HostScope) => void | Promise<void>;
}

interface StepStageContractOptions<
  Req, Res, S,
  ReqSpec extends KeySpec<Req>,
  ResSpec extends KeySpec<Res>,
  ChildReqSpec extends KeySpec<Req>,
  ChildResSpec extends KeySpec<Res>,
> extends BaseContractOptions<Req, Res, S, ReqSpec, ResSpec> {
  readonly stage: SpaceStep<Req, Res, S>;
  readonly childRequestSpec: ChildReqSpec;
  readonly childResponseSpec: ChildResSpec;
  readonly next: (
    req: PickSpec<Req, ChildReqSpec>,
    scope: StageScope<S>,
  ) => Promise<PickSpec<Res, ChildResSpec>>;
  readonly allowShortCircuit?: boolean;
}

// Injects a fresh undeclared canary key into every child response so single-call
// continuation handoffs are verified even when the runtime open remainder is empty.
export const runStepStageContract = async <
  Req, Res, S,
  const ReqSpec extends ExactSpec<Req, ReqSpec>,
  const ResSpec extends ExactSpec<Res, ResSpec>,
  const ChildReqSpec extends ExactSpec<Req, ChildReqSpec>,
  const ChildResSpec extends ExactSpec<Res, ChildResSpec>,
>(
  options: StepStageContractOptions<Req, Res, S, ReqSpec, ResSpec, ChildReqSpec, ChildResSpec>,
): Promise<StageContractResult<PickSpec<Res, ResSpec>>> => {
  const canarySpace = defineSpace<any, any, S>();
  const childResponse: Record<string, RequiredSlot<any> | OptionalSlot<any>> = {
    ...toStageSlots(options.childResponseSpec as KeySpec<any>),
    [CANARY_KEY]: required<symbol>(),
  };
  const canaryChild = defineTerminal({
    name: 'floway:test-canary-child',
    services: service<S>(),
    request: toStageSlots(options.childRequestSpec as KeySpec<any>),
    response: childResponse,
    execute: async (childReq, childScope) => ({
      ...(await options.next(childReq as PickSpec<Req, ChildReqSpec>, childScope) as DynamicRecord),
      [CANARY_KEY]: Symbol('floway.stage.canary'),
    }),
  });

  const pipelineResponse: KeySpec<any> = {
    ...(options.responseSpec as KeySpec<any>),
    [CANARY_KEY]: options.allowShortCircuit === true ? optional : required,
  };
  const pipeline = compose({
    name: 'floway:test-canary-step',
    spaces: [canarySpace],
    request: options.requestSpec as KeySpec<any>,
    response: pipelineResponse,
    stages: [
      options.stage as SpaceStep<any, any, S>,
      canaryChild,
    ],
  });

  return await runContractWithCanaryStrip(pipeline, options.request, options.services, options);
};

interface BranchTargetContractSpec<S> {
  readonly requestSpec: KeySpec<DynamicRecord>;
  readonly responseSpec: KeySpec<DynamicRecord>;
  readonly execute: (req: DynamicRecord, scope: StageScope<S>) => Promise<DynamicRecord>;
}

interface BranchStageContractOptions<
  Req, Res, S,
  ReqSpec extends KeySpec<Req>,
  ResSpec extends KeySpec<Res>,
> extends BaseContractOptions<Req, Res, S, ReqSpec, ResSpec> {
  readonly stage: SpaceBranch<Req, Res, S>;
  readonly targets: Readonly<Record<string, BranchTargetContractSpec<S>>>;
  readonly allowShortCircuit?: boolean;
}

export const runBranchStageContract = async <
  Req, Res, S,
  const ReqSpec extends ExactSpec<Req, ReqSpec>,
  const ResSpec extends ExactSpec<Res, ResSpec>,
>(
  options: BranchStageContractOptions<Req, Res, S, ReqSpec, ResSpec>,
): Promise<StageContractResult<PickSpec<Res, ResSpec>>> => {
  const canarySpace = defineSpace<any, any, S>();
  const targetPipelines: Record<string, Pipeline<any, any, S>> = {};

  for (const [key, spec] of Object.entries(options.targets)) {
    const response: KeySpec<any> = {
      ...(spec.responseSpec as KeySpec<any>),
      [CANARY_KEY]: required,
    };
    targetPipelines[key] = compose({
      name: `floway:test-canary-target:${key}`,
      spaces: [canarySpace],
      request: spec.requestSpec as KeySpec<any>,
      response,
      stages: [defineTerminal({
        name: `floway:test-canary-target:${key}`,
        services: service<S>(),
        request: toStageSlots(spec.requestSpec as KeySpec<any>),
        response: toStageSlots(response),
        execute: async (targetReq, targetScope) => ({
          ...(await spec.execute(targetReq as DynamicRecord, targetScope)),
          [CANARY_KEY]: Symbol(`floway.branch.canary:${key}`),
        }),
      })],
    });
  }

  const boundTail = (options.stage.to as (targets: Record<string, Pipeline<any, any, S>>) => SpaceTail<any, any, S>)(
    targetPipelines,
  );
  const pipelineResponse: KeySpec<any> = {
    ...(options.responseSpec as KeySpec<any>),
    [CANARY_KEY]: options.allowShortCircuit === true || Object.keys(options.targets).length === 0 ? optional : required,
  };
  const pipeline = compose({
    name: 'floway:test-canary-branch',
    spaces: [canarySpace],
    request: options.requestSpec as KeySpec<any>,
    response: pipelineResponse,
    stages: [boundTail],
  });

  return await runContractWithCanaryStrip(pipeline, options.request, options.services, options);
};
