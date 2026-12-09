import { parseCustomUpstreamConfig, type CustomUpstreamConfig } from '../../config.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type PickSpec,
  type Step,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_OP_SLUG,
  withUsageModelKey,
  type UpstreamBaseRequest,
  type UpstreamOpBaseRequest,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type CustomStandardOp =
  | 'alphaSearch'
  | 'openaiCompletions'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'openaiAudioTranscriptions'
  | 'rerank'
  | 'decision';

export type CustomAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

export type CustomOp = CustomStandardOp | CustomAnthropicOp;

export type CustomAnthropicRequest<Op extends CustomAnthropicOp> =
  UpstreamOpBaseRequest<Op> & { anthropicBeta: readonly string[] };

export interface PreparedCustomHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
  readonly usageModelKey?: string;
}

interface CustomPrepareStepRequest<Op extends CustomOp> extends UpstreamBaseRequest {
  payload: UpstreamRequestPayload<Op>;
  anthropicBeta?: readonly string[];
}

const configFromCustomSnapshot = (upstream: UpstreamSnapshot): CustomUpstreamConfig => {
  if (upstream.kind !== 'custom') {
    throw new Error(`Expected custom upstream record, got ${upstream.kind}`);
  }
  return parseCustomUpstreamConfig(upstream.config);
};

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string');

const readAnthropicBeta = (req: object): readonly string[] => {
  if ('anthropicBeta' in req && isStringArray(req.anthropicBeta)) {
    return req.anthropicBeta;
  }
  throw new Error('Expected anthropicBeta on custom Anthropic request');
};

const buildPrepareRequestStage = <Op extends CustomOp>(
  op: Op,
  needs: typeof UPSTREAM_OPEN_REQUEST | typeof UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
): Step<CustomPrepareStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  defineSpace<CustomPrepareStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().stage.step({
    name: `custom:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: { response: required },
      provides: { response: required },
    },
    execute: async (req, scope) => {
      const prepared = build(req, configFromCustomSnapshot(req.upstream));
      const res = await scope.next({
        ...req,
        'http.url': prepared.url,
        'http.method': prepared.method,
        'http.headers': prepared.headers,
        'http.body': prepared.body,
      });
      if (prepared.usageModelKey === undefined) return res;
      return {
        ...res,
        response: withUsageModelKey(res.response, prepared.usageModelKey),
      };
    },
  });

export const createCustomPrepareRequestStage = <Op extends CustomStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildPrepareRequestStage(op, UPSTREAM_OPEN_REQUEST, build);

export const createCustomAnthropicPrepareRequestStage = <Op extends CustomAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<CustomAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
): Step<CustomAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildPrepareRequestStage(
    op,
    UPSTREAM_ANTHROPIC_OPEN_REQUEST,
    (req, config) => build({ ...req, anthropicBeta: readAnthropicBeta(req) }, config),
  );
