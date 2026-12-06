import { defaultStubLogger } from './stubs.ts';
import {
  compile,
  createHostScope,
  createLogger,
  optional,
  required,
  withStageLogger,
} from '@floway-dev/pipeline';
import type {
  DynamicTailTarget,
  HostScope,
  KeySpec,
  LogEntry,
  LoggedServices,
  LogSink,
  NamedTailTargets,
  PickSpec,
  Pipeline,
  Space,
  Stage,
  StageScope,
  Tail,
} from '@floway-dev/pipeline';

const CANARY_KEY = '__floway_stage_contract_canary__';
type CanaryResponse = { readonly [CANARY_KEY]: symbol };
type DynamicRecord = Record<string, unknown>;
type AnySpace<S> = Space<DynamicRecord, DynamicRecord, S>;

interface StageContractResult<O> {
  readonly answer: O;
  readonly logs: readonly LogEntry[];
  readonly background: readonly PromiseSettledResult<unknown>[];
}

interface BaseContractOptions<Req, Res, S, EntrySpec extends KeySpec<Req>, ExitSpec extends KeySpec<Res>> {
  readonly space: Space<Req, Res, S>;
  readonly entry: EntrySpec;
  readonly exit: ExitSpec;
  readonly request: PickSpec<Req, EntrySpec>;
  readonly services: S;
  readonly signal?: AbortSignal;
  readonly log?: LogSink;
  readonly onAnswer?: (answer: PickSpec<Res, ExitSpec>, host: HostScope) => void | Promise<void>;
}

const hasLogger = (value: unknown): value is LoggedServices =>
  typeof value === 'object'
  && value !== null
  && 'log' in value
  && typeof (value as { log?: unknown }).log === 'object'
  && (value as { log?: unknown }).log !== null
  && typeof (value as { log?: { child?: unknown } }).log?.child === 'function';

const runContractPipeline = async <I, O, S>(
  pipeline: Pipeline<I, DynamicRecord, S>,
  input: I,
  services: S,
  options: {
    readonly signal?: AbortSignal;
    readonly log?: LogSink;
    readonly onAnswer?: (answer: O, host: HostScope) => void | Promise<void>;
  },
): Promise<StageContractResult<O>> => {
  const compiled = compile(pipeline);
  const logs: LogEntry[] = [];
  const bgTasks: Promise<unknown>[] = [];
  const rootLog = createLogger(entryLog => {
    logs.push(entryLog);
    options.log?.(entryLog);
  });
  const host = createHostScope({
    signal: options.signal ?? new AbortController().signal,
    waitUntil: promise => { bgTasks.push(promise); },
    log: rootLog,
  });

  const logged = hasLogger(services);
  const runServices = logged && (options.log !== undefined || services.log === defaultStubLogger)
    ? (Object.create(services, { log: { enumerable: true, value: rootLog } }) as S)
    : services;

  let call: Promise<DynamicRecord> | null = null;
  let cleanAnswer!: O;
  let completed = false;
  try {
    call = host.run(compiled, input, {
      services: runServices,
      ...(logged ? { deriveServices: withStageLogger as unknown as (s: S, stageName: string) => S } : {}),
    });
    const { [CANARY_KEY]: _canary, ...clean } = await call;
    cleanAnswer = clean as O;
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

interface ThroughStageContractOptions<
  Req, Res, S,
  EntrySpec extends KeySpec<Req>,
  ExitSpec extends KeySpec<Res>,
  ChildNeeds extends KeySpec<Req>,
  ChildReturns extends KeySpec<Res>,
> extends BaseContractOptions<Req, Res, S, EntrySpec, ExitSpec> {
  readonly stage: Stage<Req, Res, S>;
  readonly childNeeds: ChildNeeds;
  readonly childReturns: ChildReturns;
  readonly next: (
    req: PickSpec<Req, ChildNeeds>,
    scope: StageScope<S>,
  ) => Promise<PickSpec<Res, ChildReturns>>;
  readonly allowInPlaceReturn?: boolean;
}

// Injects a fresh undeclared canary key into every child response so single-call
// continuation handoffs are verified even when the runtime open remainder is empty.
export const runThroughStageContract = async <
  Req, Res, S,
  const EntrySpec extends KeySpec<Req>,
  const ExitSpec extends KeySpec<Res>,
  const ChildNeeds extends KeySpec<Req>,
  const ChildReturns extends KeySpec<Res>,
>(
  options: ThroughStageContractOptions<Req, Res, S, EntrySpec, ExitSpec, ChildNeeds, ChildReturns>,
): Promise<StageContractResult<PickSpec<Res, ExitSpec>>> => {
  const canarySpace = options.space.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
  const canaryChild = canarySpace.defineStage({
    name: 'floway:test-canary-child',
    needs: options.childNeeds as KeySpec<DynamicRecord>,
    returns: { ...(options.childReturns as KeySpec<DynamicRecord>), [CANARY_KEY]: required },
    execute: async (childReq, childScope) => ({
      ...(await options.next(childReq as PickSpec<Req, ChildNeeds>, childScope) as DynamicRecord),
      [CANARY_KEY]: Symbol('floway.stage.canary'),
    }),
  });

  const pipeline = canarySpace.compose('floway:test-canary-through', {
    entry: options.entry as KeySpec<DynamicRecord>,
    exit: {
      ...(options.exit as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowInPlaceReturn === true ? optional : required,
    },
    stages: [options.stage as unknown as Stage<DynamicRecord, DynamicRecord, S>],
    tail: canaryChild,
  }) as unknown as Pipeline<PickSpec<Req, EntrySpec>, DynamicRecord, S>;

  return await runContractPipeline(pipeline, options.request, options.services, options);
};

interface IntoTargetContractSpec<TargetReq, TargetRes, S> {
  readonly space?: Space<TargetReq, TargetRes, S>;
  readonly entry: KeySpec<TargetReq>;
  readonly exit: KeySpec<TargetRes>;
  readonly execute: (req: DynamicRecord, scope: StageScope<S>) => Promise<DynamicRecord>;
}

interface IntoStageContractOptions<
  Req, Res, S,
  EntrySpec extends KeySpec<Req>,
  ExitSpec extends KeySpec<Res>,
  Targets extends NamedTailTargets<any> | DynamicTailTarget<any>,
> extends BaseContractOptions<Req, Res, S, EntrySpec, ExitSpec> {
  readonly stage: Tail<Req, Res, S, Targets>;
  readonly targets: Readonly<Record<string, IntoTargetContractSpec<any, any, S>>>;
  readonly allowInPlaceReturn?: boolean;
}

export const runIntoStageContract = async <
  Req, Res, S,
  const EntrySpec extends KeySpec<Req>,
  const ExitSpec extends KeySpec<Res>,
  Targets extends NamedTailTargets<any> | DynamicTailTarget<any>,
>(
  options: IntoStageContractOptions<Req, Res, S, EntrySpec, ExitSpec, Targets>,
): Promise<StageContractResult<PickSpec<Res, ExitSpec>>> => {
  const canarySpace = options.space.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
  const targetPipelines: Record<string, Pipeline<DynamicRecord, DynamicRecord, S>> = {};

  for (const [key, spec] of Object.entries(options.targets)) {
    const targetCanarySpace = ((spec.space ?? options.space) as unknown as AnySpace<S>)
      .extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
    const exit: KeySpec<DynamicRecord> = { ...(spec.exit as KeySpec<DynamicRecord>), [CANARY_KEY]: required };
    targetPipelines[key] = targetCanarySpace.compose(`floway:test-canary-target:${key}`, {
      entry: spec.entry as KeySpec<DynamicRecord>,
      exit,
      tail: targetCanarySpace.defineStage({
        name: `floway:test-canary-target:${key}`,
        needs: spec.entry as KeySpec<DynamicRecord>,
        returns: exit,
        execute: async (targetReq, targetScope) => ({
          ...(await spec.execute(targetReq, targetScope)),
          [CANARY_KEY]: Symbol(`floway.into.canary:${key}`),
        }),
      }),
    });
  }

  const composeAny = canarySpace.compose as unknown as (
    name: string,
    spec: DynamicRecord,
  ) => Pipeline<PickSpec<Req, EntrySpec>, DynamicRecord, S>;

  const pipeline = composeAny('floway:test-canary-into', {
    entry: options.entry,
    exit: {
      ...(options.exit as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowInPlaceReturn === true || Object.keys(options.targets).length === 0 ? optional : required,
    },
    tail: options.stage,
    targets: targetPipelines,
  });

  return await runContractPipeline(pipeline, options.request, options.services, options);
};

interface TerminalStageContractOptions<
  Req, Res, S,
  EntrySpec extends KeySpec<Req>,
  ExitSpec extends KeySpec<Res>,
> extends BaseContractOptions<Req, Res, S, EntrySpec, ExitSpec> {
  readonly stage: Tail<Req, Res, S>;
}

export const runTerminalStageContract = async <
  Req, Res, S,
  const EntrySpec extends KeySpec<Req>,
  const ExitSpec extends KeySpec<Res>,
>(
  options: TerminalStageContractOptions<Req, Res, S, EntrySpec, ExitSpec>,
): Promise<StageContractResult<PickSpec<Res, ExitSpec>>> => {
  const anySpace = options.space as unknown as AnySpace<S>;
  const pipeline = anySpace.compose('floway:test-canary-tail', {
    entry: options.entry as KeySpec<DynamicRecord>,
    exit: options.exit as KeySpec<DynamicRecord>,
    tail: options.stage as unknown as Tail<DynamicRecord, DynamicRecord, S>,
  }) as unknown as Pipeline<PickSpec<Req, EntrySpec>, DynamicRecord, S>;

  return await runContractPipeline(pipeline, options.request, options.services, options);
};
