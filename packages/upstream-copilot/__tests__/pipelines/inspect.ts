import { copilotFactsFor } from '../../src/pipelines/common/facts.ts';
import { getHeaders, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type ManagedStream,
  type Pipeline,
  type Result,
} from '@floway-dev/pipeline';
import { parseAnthropicBetaHeader } from '@floway-dev/protocols/anthropic-messages';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, stubUpstreamModel } from '@floway-dev/test-utils';
import {
  toUpstreamModelSnapshot,
  type ProtocolStreamError,
  type UpstreamEvent,
  type UpstreamModel,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type StageEvent<Op extends UpstreamOperation> = UpstreamEvent<Op>;

export interface StageFixture<Op extends UpstreamOperation> {
  payload: UpstreamPayload<Op>;
  model?: UpstreamModel;
  modelSnapshot?: UpstreamModelSnapshot;
  headers?: Headers | HttpHeaders;
  anthropicBeta?: readonly string[];
  httpResponse?: HttpResponseFact | null;
}

export interface InspectTerminalScope<Op extends UpstreamOperation> {
  readonly stream: (
    events: AsyncIterable<StageEvent<Op>> | Iterable<StageEvent<Op>>,
  ) => ManagedStream<StageEvent<Op>, ProtocolStreamError>;
  readonly streamResults: (
    events: AsyncIterable<Result<StageEvent<Op>, ProtocolStreamError>> | Iterable<Result<StageEvent<Op>, ProtocolStreamError>>,
  ) => ManagedStream<StageEvent<Op>, ProtocolStreamError>;
}

export type InspectedPipeline<Op extends UpstreamOperation> = Pipeline<
  {
    readonly 'http.headers': HttpHeaders;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<Op>;
  },
  {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<Op>;
  },
  UpstreamServices
>;

const normalizeFixtureHeaders = (
  headers: Headers | HttpHeaders | undefined,
  anthropicBeta: readonly string[] | undefined,
): HttpHeaders => {
  const lines: HttpHeaders = headers === undefined
    ? []
    : headers instanceof Headers
      ? [...headers]
      : [...headers];
  if (anthropicBeta !== undefined && anthropicBeta.length > 0) {
    return [...lines.filter(([name]) => name.toLowerCase() !== 'anthropic-beta'), ['anthropic-beta', anthropicBeta.join(',')]];
  }
  return lines;
};

export const createInspectHarness = <Op extends UpstreamOperation>(
  _operation: Op,
  fixture: StageFixture<NoInfer<Op>>,
  terminal?: (scope: InspectTerminalScope<Op>) => UpstreamOutcome<Op>,
) => {
  let observed: { readonly headers: HttpHeaders; readonly payload: UpstreamPayload<Op> } | undefined;
  const canary = createResponseCanary(copilotFactsFor<Op>());
  const verifyCanary = canary.space.defineStage({
    name: 'canary.verify-if-reached',
    through: {
      request: { needs: {}, provides: {}, consumes: [] },
      response: {
        needs: { [canary.key]: optional<symbol>() },
        provides: {},
        consumes: [canary.key],
      },
    },
    async execute(facts, scope) {
      const response = await scope.next(facts);
      if (observed !== undefined) assertResponseCanary(response, canary.token);
      const { [canary.key]: _token, ...rest } = response;
      return rest;
    },
  });

  const entry = {
    'http.headers': required<HttpHeaders>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<Op>>(),
  } as const;

  const exit = {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<Op>>(),
  } as const;

  const ending = canary.space.defineStage({
    name: 'observe-wire-request',
    request: { needs: entry },
    return: { provides: exit },
    async execute(facts, scope) {
      observed = { headers: facts['http.headers'], payload: facts.payload };
      const outcome: UpstreamOutcome<Op> = terminal === undefined
        ? { kind: 'error', source: 'local', error: 'Test terminal' }
        : terminal({
            stream: events => scope.createStream<StageEvent<Op>, ProtocolStreamError>(async function* () {
              for await (const event of events) yield { ok: true, value: event };
            }),
            streamResults: items => scope.createStream<StageEvent<Op>, ProtocolStreamError>(async function* () {
              for await (const item of items) yield item;
            }),
          });
      return {
        http: fixture.httpResponse === undefined ? null : fixture.httpResponse,
        outcome,
      };
    },
  });

  const start = (pipeline: InspectedPipeline<Op>) => {
    const controller = new AbortController();
    const background: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: controller.signal,
      waitUntil: work => { background.push(work); },
    });
    const model = fixture.modelSnapshot ?? toUpstreamModelSnapshot(fixture.model ?? stubUpstreamModel());
    const request = {
      'http.headers': normalizeFixtureHeaders(fixture.headers, fixture.anthropicBeta),
      model,
      payload: fixture.payload,
    };
    const call = host.run(asEntry(pipeline), request, {
      services: createTestUpstreamServices(() => {
        throw new Error('Test terminal owns the response');
      }),
    });
    return {
      host,
      call,
      result: call.then(facts => ({
        http: facts.http,
        outcome: facts.outcome,
      })),
      async settle() {
        await Promise.all(background);
      },
      cleanup() {
        controller.abort();
        try {
          host.discard(call);
        } catch {
          // Call already discarded or host already closed.
        }
        host.close();
      },
      request() {
        if (observed === undefined) throw new Error('Test terminal was not reached');
        return observed;
      },
      reachedTerminal() {
        return observed !== undefined;
      },
    };
  };

  const inspect = async (pipeline: InspectedPipeline<Op>) => {
    const { host, call, result, settle, cleanup, request, reachedTerminal } = start(pipeline);
    const items: Result<StageEvent<Op>, ProtocolStreamError>[] = [];
    let response: UpstreamOutcome<Op>;
    let http: HttpResponseFact | null;
    try {
      ({ outcome: response, http } = await result);
      if (response.kind === 'stream') {
        for await (const item of host.read(response.stream)) items.push(item);
      }
      host.discard(call);
      await settle();
    } finally {
      cleanup();
    }
    if (!reachedTerminal()) {
      return {
        payload: fixture.payload,
        headers: new Headers(),
        headerLines: [] as HttpHeaders,
        anthropicBeta: [] as string[],
        http,
        response,
        items,
        reachedTerminal: false,
      };
    }
    const { headers: headerLines, payload } = request();
    const observedHeaders = new Headers(headerLines.map(([name, value]) => {
      if (typeof value !== 'string') throw new TypeError(`Unexpected secret header ${name}`);
      return [name, value];
    }));
    const anthropicBeta = getHeaders(headerLines, 'anthropic-beta').flatMap(value =>
      typeof value === 'string' ? parseAnthropicBetaHeader(value) : []);
    return { payload, headers: observedHeaders, headerLines, anthropicBeta, http, response, items, reachedTerminal: true };
  };

  return {
    space: canary.space,
    entry,
    exit,
    verifyCanary,
    injectCanary: canary.inject,
    ending,
    start,
    inspect,
  };
};

export type InspectBuilder<Op extends UpstreamOperation> = ReturnType<typeof createInspectHarness<Op>>;

export const startPipeline = <Op extends UpstreamOperation>(
  operation: Op,
  build: (harness: InspectBuilder<Op>) => InspectedPipeline<Op>,
  fixture: StageFixture<NoInfer<Op>>,
  terminal?: (scope: InspectTerminalScope<Op>) => UpstreamOutcome<Op>,
) => {
  const harness = createInspectHarness(operation, fixture, terminal);
  return harness.start(build(harness));
};

export const inspectPipeline = async <Op extends UpstreamOperation>(
  operation: Op,
  build: (harness: InspectBuilder<Op>) => InspectedPipeline<Op>,
  fixture: StageFixture<NoInfer<Op>>,
  terminal?: (scope: InspectTerminalScope<Op>) => UpstreamOutcome<Op>,
) => {
  const harness = createInspectHarness(operation, fixture, terminal);
  return await harness.inspect(build(harness));
};
