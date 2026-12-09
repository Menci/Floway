import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../../config.ts';
import { detachKimiCodeProbes } from '../../probe.ts';
import {
  defineSpace,
  err,
  required,
  type HttpHeaders,
  type PickSpec,
  type Result,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  responseHeadOf,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  type UpstreamBaseRequest,
  type UpstreamError,
  type UpstreamOk,
  type UpstreamOpBaseRequest,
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
const armKimiCodeProbesForResult = (
  upstream: UpstreamSnapshot,
  config: KimiCodeUpstreamConfig,
  result: Result<UpstreamOk<unknown>, UpstreamError>,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
): void => {
  if (!result.ok && result.error.kind === 'transport') return;
  const head = responseHeadOf(result);
  if (head === null) return;
  if ((head.status >= 200 && head.status < 300) || head.status === 403 || head.status === 429) {
    detachKimiCodeProbes(upstream, config, scope, head.status === 403 || head.status === 429);
  }
};

const buildDispatchRequestStage = <Op extends KimiCodeOp>(
  op: Op,
  needs: typeof UPSTREAM_CLOSED_REQUEST | typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  prepare: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, UpstreamError>,
): Step<KimiCodeDispatchStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  defineSpace<KimiCodeDispatchStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().stage.step({
    name: `kimi-code:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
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
    shortCircuit: {
      response: required,
    },
    execute: async (req, scope) => {
      const config = parseKimiCodeConfigFromSnapshot(req.upstream);
      const prepared = prepare(req, config);
      if (!prepared.ok) return { response: err(prepared.error) };

      const { url, method, headers, body, armProbes, transformResponse } = prepared.value;
      const res = await scope.next({
        ...req,
        'http.url': url,
        'http.method': method,
        'http.headers': headers,
        'http.body': body,
      });
      if (armProbes) {
        armKimiCodeProbesForResult(req.upstream, config, res.response, scope);
      }
      if (transformResponse === undefined) return res;
      return {
        ...res,
        response: transformResponse(res.response, scope),
      };
    },
  });

export const createKimiCodeDispatchRequestStage = <Op extends KimiCodeStandardOp>(
  op: Op,
  prepare: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, UpstreamError>,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildDispatchRequestStage(op, UPSTREAM_CLOSED_REQUEST, prepare);

export const createKimiCodeAnthropicDispatchRequestStage = <Op extends KimiCodeAnthropicOp>(
  op: Op,
  prepare: (
    req: PickSpec<KimiCodeAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, UpstreamError>,
): Step<KimiCodeAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildDispatchRequestStage(
    op,
    UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    (req, config) => prepare({ ...req, anthropicBeta: readAnthropicBeta(req) }, config),
  );
