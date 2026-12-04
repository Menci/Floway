import { defaultStubLogger } from './stubs.ts';
import {
  asEntry,
  createHostScope,
  createLogger,
  optional,
  required,
  withStageLogger,
} from '@floway-dev/pipeline';
import type {
  FactSpace,
  FactsFromSpec,
  HostScope,
  KeySpec,
  LogEntry,
  LoggedServices,
  LogSink,
  Pipeline,
  Stage,
  StageKind,
  StageScope,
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

const runContractEntry = async <I, O, S>(
  pipeline: Pipeline<I, DynamicRecord, S>,
  facts: I,
  services: S,
  options: {
    readonly signal?: AbortSignal;
    readonly log?: LogSink;
    readonly onAnswer?: (answer: O, host: HostScope) => void | Promise<void>;
  },
): Promise<StageContractResult<O>> => {
  const entry = asEntry(pipeline);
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
    call = host.run(entry, facts, {
      services: runServices,
      ...(logged ? { scopeServices: withStageLogger as unknown as (s: S, stageName: string) => S } : {}),
    });
    const { [CANARY_KEY]: _canary, ...clean } = await call;
    cleanAnswer = clean as O;
    if (options.onAnswer !== undefined) await options.onAnswer(cleanAnswer, host);
    completed = true;
  } finally {
    if (call !== null) host.abort(call).discard();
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
  readonly stage: Stage<Rq, Rs, S, 'through'>;
  readonly childNeeds: ChildNeeds;
  readonly childReturns: ChildReturns;
  readonly next: (
    facts: FactsFromSpec<Rq, ChildNeeds>,
    scope: StageScope<S, never, never>,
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
    request: { needs: options.childNeeds as KeySpec<DynamicRecord> },
    return: { ...(options.childReturns as KeySpec<DynamicRecord>), [CANARY_KEY]: required },
    execute: async (childFacts, childScope) => ({
      ...(await options.next(childFacts as FactsFromSpec<Rq, ChildNeeds>, childScope) as DynamicRecord),
      [CANARY_KEY]: Symbol('floway.stage.canary'),
    }),
  });

  const pipeline = canarySpace.compose({
    entry: options.entry as KeySpec<DynamicRecord>,
    exit: {
      ...(options.exit as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowInPlaceReturn === true ? optional : required,
    },
    stages: [options.stage as unknown as Stage<DynamicRecord, DynamicRecord, S, 'through'>],
    ending: canaryChild,
  }) as unknown as Pipeline<FactsFromSpec<Rq, EntrySpec>, DynamicRecord, S>;

  return await runContractEntry(pipeline, options.facts, options.services, options);
};

interface IntoTargetContractSpec<TargetRq, TargetRs, S> {
  readonly space?: FactSpace<TargetRq, TargetRs, S>;
  readonly entry: KeySpec<TargetRq>;
  readonly exit: KeySpec<TargetRs>;
  readonly execute: (facts: DynamicRecord, scope: StageScope<S, never, never>) => Promise<DynamicRecord>;
}

interface IntoStageContractOptions<
  Rq, Rs, S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
  Kind extends Exclude<StageKind, 'through' | 'terminal'>,
> extends BaseContractOptions<Rq, Rs, S, EntrySpec, ExitSpec> {
  readonly stage: Stage<Rq, Rs, S, Kind>;
  readonly targets: Readonly<Record<string, IntoTargetContractSpec<any, any, S>>>;
  readonly allowInPlaceReturn?: boolean;
}

export const runIntoStageContract = async <
  Rq, Rs, S,
  const EntrySpec extends KeySpec<Rq>,
  const ExitSpec extends KeySpec<Rs>,
  Kind extends Exclude<StageKind, 'through' | 'terminal'>,
>(
  options: IntoStageContractOptions<Rq, Rs, S, EntrySpec, ExitSpec, Kind>,
): Promise<StageContractResult<FactsFromSpec<Rs, ExitSpec>>> => {
  const canarySpace = options.space.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
  const targetPipelines: Record<string, Pipeline<DynamicRecord, DynamicRecord, S>> = {};

  for (const [key, spec] of Object.entries(options.targets)) {
    const targetCanarySpace = ((spec.space ?? options.space) as unknown as AnySpace<S>)
      .extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
    const exit: KeySpec<DynamicRecord> = { ...(spec.exit as KeySpec<DynamicRecord>), [CANARY_KEY]: required };
    targetPipelines[key] = targetCanarySpace.compose({
      entry: spec.entry as KeySpec<DynamicRecord>,
      exit,
      ending: targetCanarySpace.defineStage({
        name: `floway:test-canary-target:${key}`,
        request: { needs: spec.entry as KeySpec<DynamicRecord> },
        return: exit,
        execute: async (targetFacts, targetScope) => ({
          ...(await spec.execute(targetFacts, targetScope)),
          [CANARY_KEY]: Symbol(`floway.into.canary:${key}`),
        }),
      }),
    });
  }

  const composeAny = canarySpace.compose as unknown as (
    spec: DynamicRecord,
  ) => Pipeline<FactsFromSpec<Rq, EntrySpec>, DynamicRecord, S>;

  const pipeline = composeAny({
    entry: options.entry,
    exit: {
      ...(options.exit as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowInPlaceReturn === true || Object.keys(options.targets).length === 0 ? optional : required,
    },
    ending: options.stage,
    targets: targetPipelines,
  });

  return await runContractEntry(pipeline, options.facts, options.services, options);
};

interface TerminalStageContractOptions<
  Rq, Rs, S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
> extends BaseContractOptions<Rq, Rs, S, EntrySpec, ExitSpec> {
  readonly stage: Stage<Rq, Rs, S, 'terminal'>;
}

export const runTerminalStageContract = async <
  Rq, Rs, S,
  const EntrySpec extends KeySpec<Rq>,
  const ExitSpec extends KeySpec<Rs>,
>(
  options: TerminalStageContractOptions<Rq, Rs, S, EntrySpec, ExitSpec>,
): Promise<StageContractResult<FactsFromSpec<Rs, ExitSpec>>> => {
  const anySpace = options.space as unknown as AnySpace<S>;
  const pipeline = anySpace.compose({
    entry: options.entry as KeySpec<DynamicRecord>,
    exit: options.exit as KeySpec<DynamicRecord>,
    ending: options.stage as unknown as Stage<DynamicRecord, DynamicRecord, S, 'terminal'>,
  }) as unknown as Pipeline<FactsFromSpec<Rq, EntrySpec>, DynamicRecord, S>;

  return await runContractEntry(pipeline, options.facts, options.services, options);
};
