import {
  compile,
  createHostScope,
  optional,
  required,
} from '@floway-dev/pipeline';
import type {
  DynamicBranch,
  HostScope,
  KeySpec,
  LogEntry,
  LogSink,
  PickSpec,
  Pipeline,
  Space,
  StageScope,
  StaticBranch,
  Step,
  Tail,
} from '@floway-dev/pipeline';

const CANARY_KEY = '__floway_stage_contract_canary__';
type CanaryResponse = { readonly [CANARY_KEY]: symbol };
type DynamicRecord = Record<string, unknown>;
type AnySpace<S> = Space<DynamicRecord, DynamicRecord, S>;

interface StageContractResult<Res> {
  readonly answer: Res;
  readonly logs: readonly LogEntry[];
  readonly background: readonly PromiseSettledResult<unknown>[];
}

interface BaseContractOptions<Req, Res, S, ReqSpec extends KeySpec<Req>, ResSpec extends KeySpec<Res>> {
  readonly space: Space<Req, Res, S>;
  readonly requestSpec: ReqSpec;
  readonly responseSpec: ResSpec;
  readonly request: PickSpec<Req, ReqSpec>;
  readonly services: S;
  readonly signal?: AbortSignal;
  readonly onLog?: LogSink;
  readonly onAnswer?: (answer: PickSpec<Res, ResSpec>, host: HostScope) => void | Promise<void>;
}

const runContractPipeline = async <Req, Res, S>(
  pipeline: Pipeline<Req, DynamicRecord, S>,
  request: Req,
  services: S,
  options: {
    readonly signal?: AbortSignal;
    readonly onLog?: LogSink;
    readonly onAnswer?: (answer: Res, host: HostScope) => void | Promise<void>;
  },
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

  let call: Promise<DynamicRecord> | null = null;
  let cleanAnswer!: Res;
  let completed = false;
  try {
    call = host.run(compiled, request, services);
    const { [CANARY_KEY]: _canary, ...clean } = await call;
    cleanAnswer = clean as Res;
    if (options.onAnswer !== undefined) await options.onAnswer(cleanAnswer, host);
    completed = true;
  } finally {
    if (call !== null) host.cancel(call);
    if (completed) {
      host.close();
    } else {
      try {
        host.close();
      } catch {
        // Preserve the original failure from the stage run or onAnswer callback.
      }
    }
  }

  return { answer: cleanAnswer, logs, background: await Promise.allSettled(bgTasks) };
};

interface StepStageContractOptions<
  Req, Res, S,
  ReqSpec extends KeySpec<Req>,
  ResSpec extends KeySpec<Res>,
  ChildReqSpec extends KeySpec<Req>,
  ChildResSpec extends KeySpec<Res>,
> extends BaseContractOptions<Req, Res, S, ReqSpec, ResSpec> {
  readonly stage: Step<Req, Res, S>;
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
  const ReqSpec extends KeySpec<Req>,
  const ResSpec extends KeySpec<Res>,
  const ChildReqSpec extends KeySpec<Req>,
  const ChildResSpec extends KeySpec<Res>,
>(
  options: StepStageContractOptions<Req, Res, S, ReqSpec, ResSpec, ChildReqSpec, ChildResSpec>,
): Promise<StageContractResult<PickSpec<Res, ResSpec>>> => {
  const canarySpace = options.space.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
  const canaryChild = canarySpace.stage.terminal({
    name: 'floway:test-canary-child',
    request: options.childRequestSpec as KeySpec<DynamicRecord>,
    response: { ...(options.childResponseSpec as KeySpec<DynamicRecord>), [CANARY_KEY]: required },
    execute: async (childReq, childScope) => ({
      ...(await options.next(childReq as PickSpec<Req, ChildReqSpec>, childScope) as DynamicRecord),
      [CANARY_KEY]: Symbol('floway.stage.canary'),
    }),
  });

  const pipeline = canarySpace.compose('floway:test-canary-step', {
    request: options.requestSpec as KeySpec<DynamicRecord>,
    response: {
      ...(options.responseSpec as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowShortCircuit === true ? optional : required,
    },
    stages: [
      options.stage as unknown as Step<DynamicRecord, DynamicRecord, S>,
      canaryChild,
    ],
  }) as unknown as Pipeline<PickSpec<Req, ReqSpec>, DynamicRecord, S>;

  return await runContractPipeline(pipeline, options.request, options.services, options);
};

interface BranchTargetContractSpec<TargetReq, TargetRes, S> {
  readonly space?: Space<TargetReq, TargetRes, S>;
  readonly requestSpec: KeySpec<TargetReq>;
  readonly responseSpec: KeySpec<TargetRes>;
  readonly execute: (req: DynamicRecord, scope: StageScope<S>) => Promise<DynamicRecord>;
}

interface BranchStageContractOptions<
  Req, Res, S,
  ReqSpec extends KeySpec<Req>,
  ResSpec extends KeySpec<Res>,
> extends BaseContractOptions<Req, Res, S, ReqSpec, ResSpec> {
  readonly stage: StaticBranch<Req, Res, S, any> | DynamicBranch<Req, Res, S, any>;
  readonly targets: Readonly<Record<string, BranchTargetContractSpec<any, any, S>>>;
  readonly allowShortCircuit?: boolean;
}

export const runBranchStageContract = async <
  Req, Res, S,
  const ReqSpec extends KeySpec<Req>,
  const ResSpec extends KeySpec<Res>,
>(
  options: BranchStageContractOptions<Req, Res, S, ReqSpec, ResSpec>,
): Promise<StageContractResult<PickSpec<Res, ResSpec>>> => {
  const canarySpace = options.space.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
  const targetPipelines: Record<string, Pipeline<DynamicRecord, DynamicRecord, S>> = {};

  for (const [key, spec] of Object.entries(options.targets)) {
    const targetCanarySpace = ((spec.space ?? options.space) as unknown as AnySpace<S>)
      .extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
    const response: KeySpec<DynamicRecord> = { ...(spec.responseSpec as KeySpec<DynamicRecord>), [CANARY_KEY]: required };
    targetPipelines[key] = targetCanarySpace.compose(`floway:test-canary-target:${key}`, {
      request: spec.requestSpec as KeySpec<DynamicRecord>,
      response,
      stages: [targetCanarySpace.stage.terminal({
        name: `floway:test-canary-target:${key}`,
        request: spec.requestSpec as KeySpec<DynamicRecord>,
        response,
        execute: async (targetReq, targetScope) => ({
          ...(await spec.execute(targetReq, targetScope)),
          [CANARY_KEY]: Symbol(`floway.branch.canary:${key}`),
        }),
      })],
    });
  }

  const boundTail = (options.stage as unknown as {
    readonly to: (targets: Record<string, Pipeline<DynamicRecord, DynamicRecord, S>>) => Tail<DynamicRecord, DynamicRecord, S>;
  }).to(targetPipelines);

  const pipeline = canarySpace.compose('floway:test-canary-branch', {
    request: options.requestSpec as KeySpec<DynamicRecord>,
    response: {
      ...(options.responseSpec as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowShortCircuit === true || Object.keys(options.targets).length === 0 ? optional : required,
    },
    stages: [boundTail],
  }) as unknown as Pipeline<PickSpec<Req, ReqSpec>, DynamicRecord, S>;

  return await runContractPipeline(pipeline, options.request, options.services, options);
};

interface TerminalStageContractOptions<
  Req, Res, S,
  ReqSpec extends KeySpec<Req>,
  ResSpec extends KeySpec<Res>,
> extends BaseContractOptions<Req, Res, S, ReqSpec, ResSpec> {
  readonly stage: Tail<Req, Res, S>;
}

export const runTerminalStageContract = async <
  Req, Res, S,
  const ReqSpec extends KeySpec<Req>,
  const ResSpec extends KeySpec<Res>,
>(
  options: TerminalStageContractOptions<Req, Res, S, ReqSpec, ResSpec>,
): Promise<StageContractResult<PickSpec<Res, ResSpec>>> => {
  const anySpace = options.space as unknown as AnySpace<S>;
  const pipeline = anySpace.compose('floway:test-canary-terminal', {
    request: options.requestSpec as KeySpec<DynamicRecord>,
    response: options.responseSpec as KeySpec<DynamicRecord>,
    stages: [options.stage as unknown as Tail<DynamicRecord, DynamicRecord, S>],
  }) as unknown as Pipeline<PickSpec<Req, ReqSpec>, DynamicRecord, S>;

  return await runContractPipeline(pipeline, options.request, options.services, options);
};
