import { parseVertexUpstreamSnapshot, type VertexUpstreamConfig } from '../../config.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type PickSpec,
  type Step,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  type UpstreamBaseRequest,
  type UpstreamOpBaseRequest,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type VertexStandardOp =
  | 'openaiChatCompletions'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens';

export type VertexAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

export type VertexOp = VertexStandardOp | VertexAnthropicOp;

export type VertexAnthropicRequest<Op extends VertexAnthropicOp> =
  UpstreamOpBaseRequest<Op> & { anthropicBeta: readonly string[] };

export interface PreparedVertexHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

interface VertexPrepareStepRequest<Op extends VertexOp> extends UpstreamBaseRequest {
  payload: UpstreamRequestPayload<Op>;
  anthropicBeta?: readonly string[];
}

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string');

const readAnthropicBeta = (req: object): readonly string[] => {
  if ('anthropicBeta' in req && isStringArray(req.anthropicBeta)) {
    return req.anthropicBeta;
  }
  throw new Error('Expected anthropicBeta on Vertex Anthropic request');
};

const buildPrepareRequestStage = <Op extends VertexOp>(
  op: Op,
  needs: typeof UPSTREAM_CLOSED_REQUEST | typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: VertexUpstreamConfig,
  ) => PreparedVertexHttpRequest,
): Step<VertexPrepareStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  defineSpace<VertexPrepareStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().stage.step({
    name: `vertex:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs,
      provides: {
        'outbound.http.method': required,
        'outbound.http.url': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
    },
    execute: async (req, scope) => {
      const { config } = parseVertexUpstreamSnapshot(req.upstream);
      const prepared = build(req, config);
      return await scope.next({
        ...req,
        'outbound.http.method': prepared.method,
        'outbound.http.url': prepared.url,
        'outbound.http.headers': prepared.headers,
        'outbound.http.body': prepared.body,
      });
    },
  });

export const createVertexPrepareRequestStage = <Op extends VertexStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: VertexUpstreamConfig,
  ) => PreparedVertexHttpRequest,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildPrepareRequestStage(op, UPSTREAM_CLOSED_REQUEST, build);

export const createVertexAnthropicPrepareRequestStage = <Op extends VertexAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<VertexAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: VertexUpstreamConfig,
  ) => PreparedVertexHttpRequest,
): Step<VertexAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildPrepareRequestStage(
    op,
    UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    (req, config) => build({ ...req, anthropicBeta: readAnthropicBeta(req) }, config),
  );
