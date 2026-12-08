import { copilotOpSpaces, type CopilotBespokeOp, type CopilotOpRequest } from '../../src/pipelines/dispatch.ts';
import {
  createStream,
  ok,
  required,
  type HttpHeaders,
  type Result,
  type Step,
  type Stream,
} from '@floway-dev/pipeline';
import { runStepStageContract, stubUpstreamModel, stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import {
  streamOutcome,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

export interface RunCopilotStageResult<Op extends CopilotBespokeOp> {
  readonly forwardedPayload: UpstreamRequestPayload<Op>;
  readonly forwardedHeaders: HttpHeaders;
  readonly outcome: UpstreamOutcome<Op>;
  readonly events: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[];
}

export const runCopilotStage = async <Op extends CopilotBespokeOp>(options: {
  readonly op: Op;
  readonly stage: Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly headers?: HttpHeaders;
  readonly model?: UpstreamModel;
  readonly services?: UpstreamServices;
  readonly streamEvents?: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] | (() => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>);
  readonly outcome?: UpstreamOutcome<Op>;
  readonly onStream?: (stream: Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>, read: <T, E>(s: Stream<T, E>) => AsyncIterable<Result<T, E>>) => Promise<void>;
}): Promise<RunCopilotStageResult<Op>> => {
  const space = copilotOpSpaces[options.op];
  let forwardedPayload!: UpstreamRequestPayload<Op>;
  let forwardedHeaders!: HttpHeaders;
  const collected: Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] = [];

  const contract = await runStepStageContract({
    space,
    stage: options.stage,
    requestSpec: {
      'http.headers': required,
      upstream: required,
      model: required,
      payload: required,
      'copilot.rawModelId': required,
      'copilot.headers': required,
    },
    responseSpec: {
      http: required,
      outcome: required,
    },
    childRequestSpec: {
      'http.headers': required,
      upstream: required,
      model: required,
      payload: required,
      'copilot.rawModelId': required,
      'copilot.headers': required,
    },
    childResponseSpec: {
      http: required,
      outcome: required,
    },
    request: {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
      model: options.model ?? stubUpstreamModel({ id: 'test-model' }),
      payload: options.payload,
      'copilot.rawModelId': options.model?.id ?? 'test-model',
      'copilot.headers': options.headers ?? [],
    },
    services: options.services ?? stubUpstreamServices(),
    next: async (childReq, childScope) => {
      forwardedPayload = childReq.payload;
      forwardedHeaders = childReq['copilot.headers'];
      if (options.outcome !== undefined) {
        return { http: null, outcome: options.outcome };
      }
      if (options.streamEvents !== undefined) {
        const source = options.streamEvents;
        const stream = createStream(childScope, () => (async function* () {
          if (typeof source === 'function') {
            yield* source();
          } else {
            for (const item of source) yield item;
          }
        })());
        return {
          http: { status: 200, statusText: 'OK', headers: [] },
          outcome: streamOutcome(stream) as UpstreamOutcome<Op>,
        };
      }
      const emptyStream = createStream<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>(childScope, () => (async function* () {})());
      return {
        http: { status: 200, statusText: 'OK', headers: [] },
        outcome: streamOutcome(emptyStream) as unknown as UpstreamOutcome<Op>,
      };
    },
    onResponse: async (res, host) => {
      if (res.outcome.kind === 'stream') {
        const stream = res.outcome.stream as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
        if (options.onStream !== undefined) {
          await options.onStream(stream, s => host.open(s));
        } else {
          for await (const item of host.open(stream)) collected.push(item);
        }
      }
    },
  });

  return {
    forwardedPayload,
    forwardedHeaders,
    outcome: contract.response.outcome,
    events: collected,
  };
};

export const okEvents = <T>(events: readonly T[]): readonly Result<T, UpstreamStreamError>[] =>
  events.map(event => ok(event));
