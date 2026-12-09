import { parseAzureUpstreamConfig, type AzureUpstreamConfig } from '../../config.ts';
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
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type AzureStandardOp =
  | 'openaiCompletions'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'openaiAudioTranscriptions'
  | 'decision';

export type AzureAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

export type AzureOp = AzureStandardOp | AzureAnthropicOp;

export type AzureAnthropicRequest<Op extends AzureAnthropicOp> =
  UpstreamOpBaseRequest<Op> & { anthropicBeta: readonly string[] };

export interface PreparedAzureHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

interface AzurePrepareStepRequest<Op extends AzureOp> extends UpstreamBaseRequest {
  payload: UpstreamRequestPayload<Op>;
  anthropicBeta?: readonly string[];
}

const configFromSnapshot = (upstream: UpstreamSnapshot): AzureUpstreamConfig => {
  if (upstream.kind !== 'azure') {
    throw new Error(`Expected azure upstream record, got ${upstream.kind}`);
  }
  return parseAzureUpstreamConfig(upstream.config);
};

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string');

const readAnthropicBeta = (req: object): readonly string[] => {
  if ('anthropicBeta' in req && isStringArray(req.anthropicBeta)) {
    return req.anthropicBeta;
  }
  throw new Error('Expected anthropicBeta on Azure Anthropic request');
};

const buildPrepareRequestStage = <Op extends AzureOp>(
  op: Op,
  needs: typeof UPSTREAM_CLOSED_REQUEST | typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: AzureUpstreamConfig,
  ) => PreparedAzureHttpRequest,
): Step<AzurePrepareStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  defineSpace<AzurePrepareStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().stage.step({
    name: `azure:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs,
      provides: {
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
    },
    execute: async (req, scope) => {
      const prepared = build(req, configFromSnapshot(req.upstream));
      return await scope.next({
        ...req,
        'outbound.http.url': prepared.url,
        'outbound.http.method': prepared.method,
        'outbound.http.headers': prepared.headers,
        'outbound.http.body': prepared.body,
      });
    },
  });

export const createAzurePrepareRequestStage = <Op extends AzureStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: AzureUpstreamConfig,
  ) => PreparedAzureHttpRequest,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildPrepareRequestStage(op, UPSTREAM_CLOSED_REQUEST, build);

export const createAzureAnthropicPrepareRequestStage = <Op extends AzureAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<AzureAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: AzureUpstreamConfig,
  ) => PreparedAzureHttpRequest,
): Step<AzureAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildPrepareRequestStage(
    op,
    UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    (req, config) => build({ ...req, anthropicBeta: readAnthropicBeta(req) }, config),
  );
