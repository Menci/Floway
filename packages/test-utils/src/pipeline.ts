import {
  asEntry,
  createHostScope,
  optional,
  required,
} from '@floway-dev/pipeline';
import type {
  FactSpace,
  FactsFromSpec,
  HostScope,
  KeySpec,
  LogEntry,
  LogSink,
  Pipeline,
  Stage,
  StageKind,
  StageScope,
} from '@floway-dev/pipeline';

const CANARY_KEY = '__floway_stage_contract_canary__';

interface CanaryResponse {
  readonly [CANARY_KEY]: symbol;
}

type DynamicRecord = Record<string, unknown>;
type AnySpace<S> = FactSpace<DynamicRecord, DynamicRecord, S>;

export interface StageContractResult<O> {
  readonly answer: O;
  readonly logs: readonly LogEntry[];
  readonly background: readonly PromiseSettledResult<unknown>[];
}

const stripCanary = <O>(raw: DynamicRecord): O => {
  const { [CANARY_KEY]: _canary, ...clean } = raw;
  return clean as O;
};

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
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;

  const host = createHostScope({
    signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
    log: entryLog => {
      logs.push(entryLog);
      options.log?.(entryLog);
    },
  });

  let call: Promise<DynamicRecord> | null = null;
  let cleanAnswer!: O;
  let completed = false;

  try {
    call = host.run(entry, facts, { services });
    const rawAnswer = await call;
    cleanAnswer = stripCanary<O>(rawAnswer);
    if (options.onAnswer !== undefined) {
      await options.onAnswer(cleanAnswer, host);
    }
    completed = true;
  } finally {
    if (call !== null) {
      host.abort(call).discard();
    }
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

  const background = await Promise.allSettled(bgTasks);
  return { answer: cleanAnswer, logs, background };
};

export interface ThroughStageContractOptions<
  Rq,
  Rs,
  S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
  ChildNeeds extends KeySpec<Rq>,
  ChildReturns extends KeySpec<Rs>,
> {
  readonly space: FactSpace<Rq, Rs, S>;
  readonly stage: Stage<Rq, Rs, S, 'through'>;
  readonly entry: EntrySpec;
  readonly exit: ExitSpec;
  readonly childNeeds: ChildNeeds;
  readonly childReturns: ChildReturns;
  readonly facts: FactsFromSpec<Rq, EntrySpec>;
  readonly services: S;
  readonly next: (
    facts: FactsFromSpec<Rq, ChildNeeds>,
    scope: StageScope<S, never, never>,
  ) => Promise<FactsFromSpec<Rs, ChildReturns>>;
  readonly allowInPlaceReturn?: boolean;
  readonly signal?: AbortSignal;
  readonly log?: LogSink;
  readonly onAnswer?: (answer: FactsFromSpec<Rs, ExitSpec>, host: HostScope) => void | Promise<void>;
}

// Injects a fresh undeclared canary key into every child response so single-call
// continuation handoffs are verified even when the runtime open remainder is empty.
export const runThroughStageContract = async <
  Rq,
  Rs,
  S,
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
    return: {
      ...(options.childReturns as KeySpec<DynamicRecord>),
      [CANARY_KEY]: required,
    },
    execute: async (childFacts, childScope) => {
      const answer = await options.next(childFacts as FactsFromSpec<Rq, ChildNeeds>, childScope);
      return {
        ...(answer as DynamicRecord),
        [CANARY_KEY]: Symbol('floway.stage.canary'),
      };
    },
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

  return await runContractEntry<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>(
    pipeline,
    options.facts,
    options.services,
    options,
  );
};

export interface IntoTargetContractSpec<TargetRq, TargetRs, S> {
  readonly space?: FactSpace<TargetRq, TargetRs, S>;
  readonly entry: KeySpec<TargetRq>;
  readonly exit: KeySpec<TargetRs>;
  readonly execute: (
    facts: DynamicRecord,
    scope: StageScope<S, never, never>,
  ) => Promise<DynamicRecord>;
}

export interface IntoStageContractOptions<
  Rq,
  Rs,
  S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
  Kind extends Exclude<StageKind, 'through' | 'terminal'>,
> {
  readonly space: FactSpace<Rq, Rs, S>;
  readonly stage: Stage<Rq, Rs, S, Kind>;
  readonly entry: EntrySpec;
  readonly exit: ExitSpec;
  readonly facts: FactsFromSpec<Rq, EntrySpec>;
  readonly services: S;
  readonly targets: Readonly<Record<string, IntoTargetContractSpec<any, any, S>>>;
  readonly allowInPlaceReturn?: boolean;
  readonly signal?: AbortSignal;
  readonly log?: LogSink;
  readonly onAnswer?: (answer: FactsFromSpec<Rs, ExitSpec>, host: HostScope) => void | Promise<void>;
}

export const runIntoStageContract = async <
  Rq,
  Rs,
  S,
  const EntrySpec extends KeySpec<Rq>,
  const ExitSpec extends KeySpec<Rs>,
  Kind extends Exclude<StageKind, 'through' | 'terminal'>,
>(
  options: IntoStageContractOptions<Rq, Rs, S, EntrySpec, ExitSpec, Kind>,
): Promise<StageContractResult<FactsFromSpec<Rs, ExitSpec>>> => {
  const canarySpace = options.space.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
  const targetPipelines: Record<string, Pipeline<DynamicRecord, DynamicRecord, S>> = {};

  for (const [key, spec] of Object.entries(options.targets)) {
    const baseTargetSpace = (spec.space ?? options.space) as unknown as AnySpace<S>;
    const targetCanarySpace = baseTargetSpace.extend<Record<never, never>, CanaryResponse>() as unknown as AnySpace<S>;
    const targetTerminal = targetCanarySpace.defineStage({
      name: `floway:test-canary-target:${key}`,
      request: { needs: spec.entry as KeySpec<DynamicRecord> },
      return: {
        ...(spec.exit as KeySpec<DynamicRecord>),
        [CANARY_KEY]: required,
      },
      execute: async (targetFacts, targetScope) => {
        const answer = await spec.execute(targetFacts, targetScope);
        return {
          ...answer,
          [CANARY_KEY]: Symbol(`floway.into.canary:${key}`),
        };
      },
    });

    targetPipelines[key] = targetCanarySpace.compose({
      entry: spec.entry as KeySpec<DynamicRecord>,
      exit: {
        ...(spec.exit as KeySpec<DynamicRecord>),
        [CANARY_KEY]: required,
      },
      ending: targetTerminal,
    });
  }

  const composeAny = canarySpace.compose as unknown as (
    spec: DynamicRecord,
  ) => Pipeline<FactsFromSpec<Rq, EntrySpec>, DynamicRecord, S>;

  const pipeline = composeAny({
    entry: options.entry,
    exit: {
      ...(options.exit as KeySpec<DynamicRecord>),
      [CANARY_KEY]: options.allowInPlaceReturn === true || Object.keys(options.targets).length === 0
        ? optional
        : required,
    },
    ending: options.stage,
    targets: targetPipelines,
  });

  return await runContractEntry<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>(
    pipeline,
    options.facts,
    options.services,
    options,
  );
};

export interface TerminalStageContractOptions<
  Rq,
  Rs,
  S,
  EntrySpec extends KeySpec<Rq>,
  ExitSpec extends KeySpec<Rs>,
> {
  readonly space: FactSpace<Rq, Rs, S>;
  readonly stage: Stage<Rq, Rs, S, 'terminal'>;
  readonly entry: EntrySpec;
  readonly exit: ExitSpec;
  readonly facts: FactsFromSpec<Rq, EntrySpec>;
  readonly services: S;
  readonly signal?: AbortSignal;
  readonly log?: LogSink;
  readonly onAnswer?: (answer: FactsFromSpec<Rs, ExitSpec>, host: HostScope) => void | Promise<void>;
}

export const runTerminalStageContract = async <
  Rq,
  Rs,
  S,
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

  return await runContractEntry<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>(
    pipeline,
    options.facts,
    options.services,
    options,
  );
};
