import { defineCopilotOpFacts, type CopilotOpRequestFacts } from '../../src/pipelines/dispatch.ts';
import {
  ok,
  required,
  type HttpHeaders,
  type ManagedStream,
  type Result,
  type Stage,
} from '@floway-dev/pipeline';
import { runThroughStageContract, stubUpstreamModel, stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type {
  UpstreamModel,
  UpstreamOp,
  UpstreamOutcome,
  UpstreamRequestPayload,
  UpstreamResponseFacts,
  UpstreamServices,
  UpstreamStreamError,
  UpstreamStreamEvent,
} from '@floway-dev/upstream';

export interface RunCopilotStageResult<Op extends UpstreamOp> {
  readonly forwardedPayload: UpstreamRequestPayload<Op>;
  readonly forwardedHeaders: HttpHeaders;
  readonly outcome: UpstreamOutcome<Op>;
  readonly events: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[];
}

export const runCopilotStage = async <Op extends UpstreamOp>(options: {
  readonly op: Op;
  readonly stage: Stage<CopilotOpRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'>;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly headers?: HttpHeaders;
  readonly model?: UpstreamModel;
  readonly services?: UpstreamServices;
  readonly streamEvents?: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] | (() => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>);
  readonly outcome?: UpstreamOutcome<Op>;
  readonly onStream?: (stream: ManagedStream<UpstreamStreamEvent<Op>, UpstreamStreamError>, read: <T, E>(s: ManagedStream<T, E>) => AsyncIterable<Result<T, E>>) => Promise<void>;
}): Promise<RunCopilotStageResult<Op>> => {
  const space = defineCopilotOpFacts<Op>();
  let forwardedPayload!: UpstreamRequestPayload<Op>;
  let forwardedHeaders!: HttpHeaders;
  const collected: Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] = [];

  const contract = await runThroughStageContract({
    space,
    stage: options.stage,
    entry: {
      'http.headers': required,
      upstream: required,
      model: required,
      payload: required,
      'copilot.rawModelId': required,
      'copilot.headers': required,
    },
    exit: {
      http: required,
      outcome: required,
    },
    childNeeds: {
      'http.headers': required,
      upstream: required,
      model: required,
      payload: required,
      'copilot.rawModelId': required,
      'copilot.headers': required,
    },
    childReturns: {
      http: required,
      outcome: required,
    },
    facts: {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
      model: options.model ?? stubUpstreamModel({ id: 'test-model' }),
      payload: options.payload,
      'copilot.rawModelId': options.model?.id ?? 'test-model',
      'copilot.headers': options.headers ?? [],
    },
    services: options.services ?? stubUpstreamServices(),
    next: async (childFacts, childScope) => {
      forwardedPayload = childFacts.payload;
      forwardedHeaders = childFacts['copilot.headers'];
      if (options.outcome !== undefined) {
        return { http: null, outcome: options.outcome };
      }
      if (options.streamEvents !== undefined) {
        const source = options.streamEvents;
        const stream = childScope.createStream(() => (async function* () {
          if (typeof source === 'function') {
            yield* source();
          } else {
            for (const item of source) yield item;
          }
        })());
        return {
          http: { status: 200, statusText: 'OK', headers: [] },
          outcome: { kind: 'stream', stream } as UpstreamOutcome<Op>,
        };
      }
      const emptyStream = childScope.createStream<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>(() => (async function* () {})());
      return {
        http: { status: 200, statusText: 'OK', headers: [] },
        outcome: { kind: 'stream', stream: emptyStream } as unknown as UpstreamOutcome<Op>,
      };
    },
    onAnswer: async (answer, host) => {
      if (answer.outcome.kind === 'stream') {
        const stream = answer.outcome.stream as ManagedStream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
        if (options.onStream !== undefined) {
          await options.onStream(stream, s => host.read(s));
        } else {
          for await (const item of host.read(stream)) collected.push(item);
        }
      }
    },
  });

  return {
    forwardedPayload,
    forwardedHeaders,
    outcome: contract.answer.outcome,
    events: collected,
  };
};

export const okEvents = <T>(events: readonly T[]): readonly Result<T, UpstreamStreamError>[] =>
  events.map(event => ok(event));
