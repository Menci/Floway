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
  FactSpace,
  FactsFromSpec,
  HostScope,
  KeySpec,
  LogEntry,
  LoggedServices,
  LogSink,
  NamedTailTargets,
  Pipeline,
  Stage,
  StageScope,
  Tail,
} from '@floway-dev/pipeline';

const CANARY_KEY = '__floway_stage_contract_canary__';
type CanaryResponse = { readonly [CANARY_KEY]: symbol };
type DynamicRecord = Record<string, unknown>;
type AnySpace<S> = FactSpace<DynamicRecord, DynamicRecord, S>;

interface StageContractResult<O> {
  readonly answer: O;
  readonly logs: readonly LogEntry[];
  readonly background: readonly PromiseSettledResult<unknown>[];
}

interface BaseContractOptions<Rq, Rs, S, EntrySpec extends KeySpec<Rq>, ExitSpec extends KeySpec<Rs>> {
  readonly space: FactSpace<Rq, Rs, S>;
  readonly entry: EntrySpec;
  readonly exit: ExitSpec;
  readonly facts: FactsFromSpec<Rq, EntrySpec>;
  readonly services: S;
  readonly signal?: AbortSignal;
  readonly log?: LogSink;
  readonly onAnswer?: (answer: FactsFromSpec<Rs, ExitSpec>, host: HostScope) => void | Promise<void>;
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
  facts: I,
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
    call = host.run(compiled, facts, {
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
  Rq, Rs, S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
  ChildNeeds extends KeySpec<Rq>,
  ChildReturns extends KeySpec<Rs>,
> extends BaseContractOptions<Rq, Rs, S, EntrySpec, ExitSpec> {
  readonly stage: Stage<Rq, Rs, S>;
  readonly childNeeds: ChildNeeds;
  readonly childReturns: ChildReturns;
  readonly next: (
    facts: FactsFromSpec<Rq, ChildNeeds>,
    scope: StageScope<S>,
  ) => Promise<FactsFromSpec<Rs, ChildReturns>>;
  readonly allowInPlaceReturn?: boolean;
}

// Injects a fresh undeclared canary key into every child response so single-call
// continuation handoffs are verified even when the runtime open remainder is empty.
export const runThroughStageContract = async <
  Rq, Rs, S,
  const EntrySpec extends KeySpec<Rq>,
  const ExitSpec extends KeySpec<Rs>,
  const ChildNeeds extends KeySpec<Rq>,
  const ChildReturns extends KeySpec<Rs>,
>(
  options: ThroughStageContractOptions<Rq, Rs, S, EntrySpec, ExitSpec, ChildNeeds, ChildReturns>,
): Promise<StageContractResult<FactsFromSpec<Rs, ExitSpec>>> => {
  const canarySpace = options.space.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
  const canaryChild = canarySpace.defineStage({
    name: 'floway:test-canary-child',
    needs: options.childNeeds as KeySpec<DynamicRecord>,
    returns: { ...(options.childReturns as KeySpec<DynamicRecord>), [CANARY_KEY]: required },
    execute: async (childFacts, childScope) => ({
      ...(await options.next(childFacts as FactsFromSpec<Rq, ChildNeeds>, childScope) as DynamicRecord),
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
  }) as unknown as Pipeline<FactsFromSpec<Rq, EntrySpec>, DynamicRecord, S>;

  return await runContractPipeline(pipeline, options.facts, options.services, options);
};

interface IntoTargetContractSpec<TargetRq, TargetRs, S> {
  readonly space?: FactSpace<TargetRq, TargetRs, S>;
  readonly entry: KeySpec<TargetRq>;
  readonly exit: KeySpec<TargetRs>;
  readonly execute: (facts: DynamicRecord, scope: StageScope<S>) => Promise<DynamicRecord>;
}

interface IntoStageContractOptions<
  Rq, Rs, S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
  Targets extends NamedTailTargets<any> | DynamicTailTarget<any>,
> extends BaseContractOptions<Rq, Rs, S, EntrySpec, ExitSpec> {
  readonly stage: Tail<Rq, Rs, S, Targets>;
  readonly targets: Readonly<Record<string, IntoTargetContractSpec<any, any, S>>>;
  readonly allowInPlaceReturn?: boolean;
}

export const runIntoStageContract = async <
  Rq, Rs, S,
  const EntrySpec extends KeySpec<Rq>,
  const ExitSpec extends KeySpec<Rs>,
  Targets extends NamedTailTargets<any> | DynamicTailTarget<any>,
>(
  options: IntoStageContractOptions<Rq, Rs, S, EntrySpec, ExitSpec, Targets>,
): Promise<StageContractResult<FactsFromSpec<Rs, ExitSpec>>> => {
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
        execute: async (targetFacts, targetScope) => ({
          ...(await spec.execute(targetFacts, targetScope)),
          [CANARY_KEY]: Symbol(`floway.into.canary:${key}`),
        }),
      }),
    });
  }

  const composeAny = canarySpace.compose as unknown as (
    name: string,
    spec: DynamicRecord,
  ) => Pipeline<FactsFromSpec<Rq, EntrySpec>, DynamicRecord, S>;

  const pipeline = composeAny('floway:test-canary-into', {
    entry: options.entry,
    exit: {
      ...(options.exit as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowInPlaceReturn === true || Object.keys(options.targets).length === 0 ? optional : required,
    },
    tail: options.stage,
    targets: targetPipelines,
  });

  return await runContractPipeline(pipeline, options.facts, options.services, options);
};

interface TerminalStageContractOptions<
  Rq, Rs, S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
> extends BaseContractOptions<Rq, Rs, S, EntrySpec, ExitSpec> {
  readonly stage: Tail<Rq, Rs, S>;
}

export const runTerminalStageContract = async <
  Rq, Rs, S,
  const EntrySpec extends KeySpec<Rq>,
  const ExitSpec extends KeySpec<Rs>,
>(
  options: TerminalStageContractOptions<Rq, Rs, S, EntrySpec, ExitSpec>,
): Promise<StageContractResult<FactsFromSpec<Rs, ExitSpec>>> => {
  const anySpace = options.space as unknown as AnySpace<S>;
  const pipeline = anySpace.compose('floway:test-canary-tail', {
    entry: options.entry as KeySpec<DynamicRecord>,
    exit: options.exit as KeySpec<DynamicRecord>,
    tail: options.stage as unknown as Tail<DynamicRecord, DynamicRecord, S>,
  }) as unknown as Pipeline<FactsFromSpec<Rq, EntrySpec>, DynamicRecord, S>;

  return await runContractPipeline(pipeline, options.facts, options.services, options);
};
