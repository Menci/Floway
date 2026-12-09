import { copilotOpSpaces, type CopilotOp, type CopilotOpRequest } from '../../src/pipelines/space.ts';
import {
  createStream,
  isStream,
  ok,
  optional,
  required,
  type HttpHeaders,
  type Result,
  type Step,
  type Stream,
} from '@floway-dev/pipeline';
import { runStepStageContract } from '@floway-dev/pipeline/testing';
import type {
  ProtocolError,
  UpstreamModel,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
  UpstreamResponse,
  UpstreamServices,
  UpstreamStreamError,
  UpstreamStreamEvent,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

export interface RunCopilotStageResult<Op extends CopilotOp> {
  readonly forwardedPayload: UpstreamRequestPayload<Op>;
  readonly forwardedHeaders: HttpHeaders;
  readonly response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
  readonly events: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[];
}

export const runCopilotStage = async <Op extends CopilotOp>(options: {
  readonly op: Op;
  readonly stage: Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly headers?: HttpHeaders;
  readonly model?: UpstreamModel;
  readonly services?: UpstreamServices;
  readonly streamEvents?: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] | (() => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>);
  readonly response?: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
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
      'inbound.headers': required,
      upstream: required,
      model: required,
      payload: required,
      'copilot.rawModelId': required,
      'copilot.headers': required,
    },
    responseSpec: {
      'http.head': required,
      response: required,
      usageModelKey: optional,
    },
    childRequestSpec: {
      'inbound.headers': required,
      upstream: required,
      model: required,
      payload: required,
      'copilot.rawModelId': required,
      'copilot.headers': required,
    },
    childResponseSpec: {
      'http.head': required,
      response: required,
    },
    request: {
      'inbound.headers': [],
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
      if (options.response !== undefined) {
        return { 'http.head': null, response: options.response };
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
          'http.head': { status: 200, headers: [] },
          response: ok(stream) as Result<UpstreamProtocolResponse<Op>, ProtocolError>,
        };
      }
      const emptyStream = createStream<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>(childScope, () => (async function* () {})());
      return {
        'http.head': { status: 200, headers: [] },
        response: ok(emptyStream) as unknown as Result<UpstreamProtocolResponse<Op>, ProtocolError>,
      };
    },
    onResponse: async (res, host) => {
      if (res.response.ok && isStream(res.response.value)) {
        const stream = res.response.value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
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
    response: contract.response.response,
    events: collected,
  };
};

export const okEvents = <T>(events: readonly T[]): readonly Result<T, UpstreamStreamError>[] =>
  events.map(event => ok(event));
