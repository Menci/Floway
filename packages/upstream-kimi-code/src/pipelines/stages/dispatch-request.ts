import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../../config.ts';
import type { KimiCodeSelectionRejection } from '../../model-selection.ts';
import { detachKimiCodeProbes } from '../../probe.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type PickSpec,
  type Result,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamBaseRequest,
  type UpstreamOpBaseRequest,
  type UpstreamProtocolError,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type KimiCodeStandardOp =
  | 'openaiChatCompletions'
  | 'openaiResponses';

export type KimiCodeAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

export type KimiCodeOp = KimiCodeStandardOp | KimiCodeAnthropicOp;

export type KimiCodeAnthropicRequest<Op extends KimiCodeAnthropicOp> =
  UpstreamOpBaseRequest<Op> & { anthropicBeta: readonly string[] };

export interface PreparedKimiCodeDispatch<Op extends KimiCodeOp> {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
  readonly resolvedModelId: string;
  readonly armProbes: boolean;
  readonly transformResponse?: (
    response: UpstreamResponse<Op>['response'],
    scope: StageScope<UpstreamServices>,
  ) => UpstreamResponse<Op>['response'];
}

interface KimiCodeDispatchStepRequest<Op extends KimiCodeOp> extends UpstreamBaseRequest {
  payload: UpstreamRequestPayload<Op>;
  anthropicBeta?: readonly string[];
}

const parseKimiCodeConfigFromSnapshot = (upstream: UpstreamSnapshot): KimiCodeUpstreamConfig => {
  if (upstream.kind !== 'kimi-code') {
    throw new TypeError(`Expected kimi-code upstream snapshot, got ${upstream.kind}`);
  }
  return parseKimiCodeUpstreamConfig(upstream.config);
};

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string');

const readAnthropicBeta = (req: object): readonly string[] => {
  if ('anthropicBeta' in req && isStringArray(req.anthropicBeta)) {
    return req.anthropicBeta;
  }
  throw new Error('Expected anthropicBeta on Kimi Code Anthropic request');
};

// Arm active quota/account probes strictly on 2xx completions and 403/429
// plan/quota refusals (forcing /usages on 403/429); skip unrelated 4xx/5xx and
// transport errors.
// https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
const armKimiCodeProbesForHead = (
  upstream: UpstreamSnapshot,
  config: KimiCodeUpstreamConfig,
  head: Result<HttpResponseHead, HttpTransportFailure>,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
): void => {
  if (!head.ok) return;
  const { status } = head.value;
  if ((status >= 200 && status < 300) || status === 403 || status === 429) {
    detachKimiCodeProbes(upstream, config, scope, status === 403 || status === 429);
  }
};

const buildDispatchRequestStage = <Op extends KimiCodeOp>(
  op: Op,
  needs: typeof UPSTREAM_CLOSED_REQUEST | typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  prepare: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, KimiCodeSelectionRejection<UpstreamProtocolError<Op>>>,
): Step<KimiCodeDispatchStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  defineSpace<KimiCodeDispatchStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().stage.step({
    name: `kimi-code:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
    request: {
      needs,
      provides: {
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
    },
    response: {
      needs: {
        'outbound.http.head': required,
        response: required,
      },
      provides: {
        response: required,
        model: required,
      },
    },
    shortCircuit: {
      'outbound.http.head': required,
      response: required,
    },
    execute: async (req, scope) => {
      const config = parseKimiCodeConfigFromSnapshot(req.upstream);
      const prepared = prepare(req, config);
      if (!prepared.ok) return prepared.error;

      const { url, method, headers, body, resolvedModelId, armProbes, transformResponse } = prepared.value;
      const res = await scope.next({
        ...req,
        'outbound.http.url': url,
        'outbound.http.method': method,
        'outbound.http.headers': headers,
        'outbound.http.body': body,
      });
      if (armProbes) {
        armKimiCodeProbesForHead(req.upstream, config, res['outbound.http.head'], scope);
      }
      const response = transformResponse === undefined ? res.response : transformResponse(res.response, scope);
      return {
        ...res,
        response,
        model: { ...req.model, upstreamModelId: resolvedModelId },
      };
    },
  });

export const createKimiCodeDispatchRequestStage = <Op extends KimiCodeStandardOp>(
  op: Op,
  prepare: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, KimiCodeSelectionRejection<UpstreamProtocolError<Op>>>,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildDispatchRequestStage(op, UPSTREAM_CLOSED_REQUEST, prepare);

export const createKimiCodeAnthropicDispatchRequestStage = <Op extends KimiCodeAnthropicOp>(
  op: Op,
  prepare: (
    req: PickSpec<KimiCodeAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, KimiCodeSelectionRejection<UpstreamProtocolError<Op>>>,
): Step<KimiCodeAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildDispatchRequestStage(
    op,
    UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    (req, config) => prepare({ ...req, anthropicBeta: readAnthropicBeta(req) }, config),
  );
