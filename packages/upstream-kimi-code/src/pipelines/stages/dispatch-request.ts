import {
  assertKimiCodeUpstreamRecord,
  parseKimiCodeUpstreamConfig,
  type KimiCodeUpstreamConfig,
} from '../../config.ts';
import {
  isKimiCodeAccountProbeDue,
  isKimiCodeUsageProbeDue,
  refreshKimiCodeAccountProbe,
  refreshKimiCodeUsageProbe,
} from '../../probe.ts';
import { readKimiCodeUpstreamState } from '../../state.ts';
import {
  optional,
  required,
  type PickSpec,
  type Result,
  type Space,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  upstreamOpSpaces,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationErrorResponse,
  type OutboundHttpRequest,
  type UpstreamBaseRequest,
  type UpstreamOpMap,
  type UpstreamProtocolError,
  type UpstreamRequest,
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

export interface PreparedKimiCodeDispatch<Op extends KimiCodeOp> extends OutboundHttpRequest {
  readonly resolvedModelId: string;
  readonly armProbes: boolean;
  readonly transformResponse?: (
    response: UpstreamResponse<Op>['response'],
    scope: StageScope<UpstreamServices>,
  ) => UpstreamResponse<Op>['response'];
}

const OUTBOUND_HTTP_PROVIDES = {
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const DISPATCH_RESPONSE_SPEC = {
  needs: {
    'outbound.http.head': required,
    response: required,
  },
  provides: {
    response: required,
    model: required,
  },
} as const;

const DISPATCH_SHORT_CIRCUIT_SPEC = {
  'outbound.http.head': required,
  'outbound.http.dialStartedAt': optional,
  response: required,
} as const;

const parseKimiCodeConfigFromSnapshot = (upstream: UpstreamSnapshot): KimiCodeUpstreamConfig => {
  if (upstream.kind !== 'kimi-code') {
    throw new TypeError(`Expected kimi-code upstream snapshot, got ${upstream.kind}`);
  }
  return parseKimiCodeUpstreamConfig(upstream.config);
};

export const detachKimiCodeProbes = (
  upstream: UpstreamSnapshot,
  config: KimiCodeUpstreamConfig,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
  forceUsage: boolean,
): void => {
  if (upstream.id === '') return;
  scope.detach(async (services, log) => {
    const repo = services.repo;
    const saved = await repo.upstreams.getById(upstream.id);
    if (saved === null || saved.version !== upstream.version) return;
    const savedConfig = assertKimiCodeUpstreamRecord(saved).config;
    if (savedConfig.apiKey !== config.apiKey || savedConfig.region !== config.region) return;

    const state = readKimiCodeUpstreamState(saved.state);
    const now = Date.now();
    const fetcher = services.http.fetcher(upstream);
    const tasks: Promise<unknown>[] = [];

    if (forceUsage || isKimiCodeUsageProbeDue(state, now)) {
      tasks.push(
        refreshKimiCodeUsageProbe(upstream.id, config, fetcher, repo, upstream.version).catch((error: unknown) => {
          log.warn(`Failed to refresh Kimi Code usage for ${upstream.id}`, { error });
        }),
      );
    }

    if (isKimiCodeAccountProbeDue(state, now)) {
      tasks.push(
        refreshKimiCodeAccountProbe(upstream.id, config, fetcher, repo, upstream.version).catch((error: unknown) => {
          log.warn(`Failed to refresh Kimi Code account for ${upstream.id}`, { error });
        }),
      );
    }

    if (tasks.length > 0) await Promise.all(tasks);
  });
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

export const createKimiCodeDispatchRequestStage = <Op extends KimiCodeStandardOp>(
  op: Op,
  prepare: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, OperationErrorResponse<UpstreamProtocolError<Op>>>,
): Step<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `kimi-code:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
    request: {
      needs: UPSTREAM_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    response: DISPATCH_RESPONSE_SPEC,
    shortCircuit: DISPATCH_SHORT_CIRCUIT_SPEC,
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

export const createKimiCodeAnthropicDispatchRequestStage = <Op extends KimiCodeAnthropicOp>(
  op: Op,
  prepare: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: KimiCodeUpstreamConfig,
  ) => Result<PreparedKimiCodeDispatch<Op>, OperationErrorResponse<UpstreamProtocolError<Op>>>,
): Step<UpstreamRequest<'anthropicMessages'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `kimi-code:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
    request: {
      needs: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    response: DISPATCH_RESPONSE_SPEC,
    shortCircuit: DISPATCH_SHORT_CIRCUIT_SPEC,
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
