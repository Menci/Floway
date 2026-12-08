import { buildCopilotHeaders, resolveCopilotToken, type CopilotAuth } from '../auth.ts';
import { parseCopilotUpstreamConfig } from '../config.ts';
import { detachCopilotQuotaCapture } from '../quota.ts';
import {
  optional,
  required,
  type HttpHeaders,
  type Space,
  type Step,
} from '@floway-dev/pipeline';
import {
  createParseResponseStage,
  defineUpstreamOpSpace,
  httpTerminal,
  NON_BILLABLE_UPSTREAM_OPS,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  upstreamBaseSpace,
  type ParseResponseOptions,
  type UpstreamContextStreamDecoder,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamRequest,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

export interface CopilotExtraRequest {
  'copilot.rawModelId': string;
  'copilot.headers': HttpHeaders;
}

export type CopilotOpRequest<Op extends UpstreamOp> = UpstreamRequest<Op> & CopilotExtraRequest;

export const copilotBaseSpace = upstreamBaseSpace.extend<
  CopilotExtraRequest,
  Record<never, never>,
  UpstreamServices
>();

const copilotBaseOpSpace = defineUpstreamOpSpace<UpstreamOp>().extend<
  CopilotExtraRequest,
  Record<never, never>,
  UpstreamServices
>();

export const defineCopilotOpSpace = <Op extends UpstreamOp>(): Space<
  CopilotOpRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
> =>
  copilotBaseOpSpace as unknown as Space<
    CopilotOpRequest<Op>,
    UpstreamResponse<Op>,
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
export const copilotQuotaCaptureStage = upstreamBaseSpace.stage.step({
  name: 'copilot:capture-quota',
  request: {
    needs: { upstream: required },
  },
  response: {
    needs: { http: required },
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
  readonly headers?: HttpHeaders;
}

export type ComposeCopilotBespokePipelineOptions<Op extends UpstreamOp> = {
  readonly op: Op;
  readonly name: string;
  readonly before: readonly Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[];
  readonly buildRequest: (args: {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModel;
    readonly payload: UpstreamRequestPayload<Op>;
    readonly rawModelId: string;
    readonly headers: HttpHeaders;
  }) => BuiltCopilotHttpRequest;
} & ([UpstreamStreamEvent<Op>] extends [never]
  ? { readonly decode?: never }
  : { readonly decode: UpstreamContextStreamDecoder<Op> });

export const composeCopilotBespokePipeline = <Op extends UpstreamOp>(
  options: ComposeCopilotBespokePipelineOptions<Op>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = defineCopilotOpSpace<Op>();
  const isBillable = !NON_BILLABLE_UPSTREAM_OPS.has(options.op);

  const dispatchStage = space.stage.step({
    name: `${options.name}:dispatch`,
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
    shortCircuit: {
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

  const parseOptions = (
    options.decode === undefined
      ? { name: `${options.name}:parse-response` }
      : { name: `${options.name}:parse-response`, decode: options.decode }
  ) as unknown as ParseResponseOptions<Op>;

  return space.compose(options.name, {
    request: UPSTREAM_PIPELINE_ENTRY,
    response: UPSTREAM_PIPELINE_EXIT,
    stages: [
      ...options.before,
      dispatchStage,
      createParseResponseStage(options.op, parseOptions),
      httpTerminal,
    ],
  });
};
