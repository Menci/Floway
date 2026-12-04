import { buildCopilotHeaders, resolveCopilotToken, type CopilotAuth } from '../auth.ts';
import { parseCopilotUpstreamConfig } from '../config.ts';
import { detachCopilotQuotaCapture } from '../quota.ts';
import {
  optional,
  required,
  type FactSpace,
  type HeaderValue,
  type HttpHeaders,
  type Stage,
} from '@floway-dev/pipeline';
import {
  createParseResponseStage,
  defineUpstreamOpFacts,
  httpTerminal,
  NON_BILLABLE_UPSTREAM_OPS,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  upstreamBaseFacts,
  type ParseResponseSpec,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamRequestFacts,
  type UpstreamRequestPayload,
  type UpstreamResponseFacts,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface CopilotExtraRequestFacts {
  'copilot.rawModelId': string;
  'copilot.headers': HttpHeaders;
}

export type CopilotOpRequestFacts<Op extends UpstreamOp> = UpstreamRequestFacts<Op> & CopilotExtraRequestFacts;

export const copilotBaseFacts = upstreamBaseFacts.extend<
  CopilotExtraRequestFacts,
  Record<never, never>,
  UpstreamServices
>();

const copilotBaseOpSpace = defineUpstreamOpFacts<UpstreamOp>().extend<
  CopilotExtraRequestFacts,
  Record<never, never>,
  UpstreamServices
>();

export const defineCopilotOpFacts = <Op extends UpstreamOp>(): FactSpace<
  CopilotOpRequestFacts<Op>,
  UpstreamResponseFacts<Op>,
  UpstreamServices
> =>
  copilotBaseOpSpace as unknown as FactSpace<
    CopilotOpRequestFacts<Op>,
    UpstreamResponseFacts<Op>,
    UpstreamServices
  >;

export const parseCopilotSnapshotAuth = (upstream: UpstreamSnapshot): CopilotAuth => {
  if (upstream.kind !== 'copilot') {
    throw new Error(`Expected copilot upstream record, got ${upstream.kind}`);
  }
  const config = parseCopilotUpstreamConfig(
    upstream.config,
    (field, expected) => new Error(`Malformed copilot upstream config: ${field} must be ${expected}`),
  );
  return {
    id: upstream.id,
    githubHost: config.githubHost,
    githubToken: config.githubToken,
  };
};

// Shared quota-harvest stage for standard table-driven Copilot pipelines in
// src/pipelines/index.ts. Bespoke chat pipelines perform the same harvest in
// their dispatch stage below.
export const copilotQuotaCaptureStage = upstreamBaseFacts.defineStage({
  name: 'copilot:capture-quota',
  through: {
    request: {
      needs: { upstream: required },
    },
    response: {
      needs: { http: required },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.http !== null) {
      detachCopilotQuotaCapture(facts.upstream.id, answer.http.headers, scope);
    }
    return answer;
  },
});

export interface BuiltCopilotHttpRequest {
  readonly path: string;
  readonly body: Uint8Array | null;
  readonly contentType: string | null;
  readonly headers?: readonly (readonly [string, HeaderValue])[];
}

export interface ComposeCopilotBespokePipelineOptions<Op extends UpstreamOp> {
  readonly op: Op;
  readonly name: string;
  readonly before: readonly Stage<CopilotOpRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'>[];
  readonly buildRequest: (args: {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModel;
    readonly payload: UpstreamRequestPayload<Op>;
    readonly rawModelId: string;
    readonly headers: HttpHeaders;
  }) => BuiltCopilotHttpRequest;
  readonly response: ParseResponseSpec<Op>;
}

export const composeCopilotBespokePipeline = <Op extends UpstreamOp>(
  options: ComposeCopilotBespokePipelineOptions<Op>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = defineCopilotOpFacts<Op>();
  const isBillable = !NON_BILLABLE_UPSTREAM_OPS.has(options.op);

  const dispatchStage = space.defineStage({
    name: `${options.name}:dispatch`,
    through: {
      request: {
        needs: {
          upstream: required,
          model: required,
          payload: required,
          'copilot.rawModelId': required,
          'copilot.headers': required,
        },
        consumes: ['copilot.rawModelId', 'copilot.headers'],
        provides: {
          'http.url': required,
          'http.method': required,
          'http.headers': required,
          'http.body': required,
        },
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        provides: {
          usageModelKey: optional,
        },
      },
    },
    return: {
      http: required,
      outcome: required,
    },
    execute: async (facts, scope) => {
      const {
        'copilot.rawModelId': rawModelId,
        'copilot.headers': copilotHeaders,
        ...rest
      } = facts;
      const auth = parseCopilotSnapshotAuth(facts.upstream);
      const tokenResult = await resolveCopilotToken(
        auth,
        scope.services.fetcher(facts.upstream),
        scope.services.repo,
        scope.signal,
      );
      if (!tokenResult.ok) {
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: tokenResult.error,
          } as UpstreamOutcome<Op>,
        };
      }

      const built = options.buildRequest({
        upstream: facts.upstream,
        model: facts.model,
        payload: facts.payload,
        rawModelId,
        headers: copilotHeaders,
      });

      const wireHeaders = buildCopilotHeaders(
        tokenResult.value.token,
        built.contentType,
        built.headers ?? copilotHeaders,
      );

      const answer = await scope.next({
        ...rest,
        'http.url': `${tokenResult.value.baseUrl}${built.path}`,
        'http.method': 'POST',
        'http.headers': wireHeaders,
        'http.body': built.body,
      });

      if (answer.http !== null) {
        detachCopilotQuotaCapture(facts.upstream.id, answer.http.headers, scope);
      }

      if (
        isBillable
        && rawModelId !== facts.model.upstreamModelId
        && answer.outcome.kind !== 'error'
      ) {
        return {
          ...answer,
          usageModelKey: rawModelId,
        };
      }
      return answer;
    },
  });

  return space.compose({
    entry: UPSTREAM_PIPELINE_ENTRY,
    exit: UPSTREAM_PIPELINE_EXIT,
    stages: [
      ...options.before,
      dispatchStage,
      createParseResponseStage(options.op, options.response, `${options.name}:parse-response`),
    ],
    ending: httpTerminal,
  });
};
