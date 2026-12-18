import type { GatewayServices } from '../space.ts';
import {
  defineBranch,
  dynamic,
  optional,
  required,
  service,
  type Err,
  type HttpHeaders,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  upstreamRegistry,
  type OperationError,
  type ProtocolError,
  type ProtocolOp,
  type ProtocolOperationResult,
  type ProtocolOpMap,
  type UpstreamModel,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

type UpstreamDispatchTestRequest<Op extends ProtocolOp> =
  & {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModel;
    readonly 'inbound.http.headers': HttpHeaders;
  }
  & ProtocolOpMap[Op]['request'];

type UpstreamDispatchTestResponse<Op extends ProtocolOp> = {
  readonly response: ProtocolOperationResult<Op>;
  readonly 'outbound.http.dialStartedAt'?: number;
};

export type UpstreamDispatchTestHandler<Op extends ProtocolOp = ProtocolOp> = (
  req: UpstreamDispatchTestRequest<Op>,
  scope: StageScope<GatewayServices>,
) => Promise<UpstreamDispatchTestResponse<Op>>;

export type UpstreamDispatchTestOverrides = ReadonlyMap<
  string,
  Partial<{ readonly [Op in ProtocolOp]: UpstreamDispatchTestHandler<Op> }>
>;

let testOverrides: UpstreamDispatchTestOverrides | null = null;

// Test-only override hook: redirects statically compiled `dispatch-upstream`
// stages (including nested sub-requests such as `alphaSearch` and
// `openaiImages*`) to stub handlers without re-compiling production pipelines.
export const setDispatchUpstreamOverridesForTesting = (
  overrides: UpstreamDispatchTestOverrides | null,
): UpstreamDispatchTestOverrides | null => {
  const previous = testOverrides;
  testOverrides = overrides;
  return previous;
};

let preflightTargetOverride: {
  readonly op: ProtocolOp;
  readonly pipeline: UpstreamPipeline<ProtocolOp, UpstreamServices>;
} | null = null;

// Scopes a synchronous `compile()` call in `compiled.ts` to validate a single
// candidate upstream pipeline against the real gateway `dispatch-upstream`
// branch contract without mutating `upstreamRegistry`.
export const withPreflightUpstreamPipeline = <T>(
  op: ProtocolOp,
  pipeline: UpstreamPipeline<ProtocolOp, UpstreamServices>,
  fn: () => T,
): T => {
  const previous = preflightTargetOverride;
  preflightTargetOverride = { op, pipeline };
  try {
    return fn();
  } finally {
    preflightTargetOverride = previous;
  }
};

const buildUpstreamTargetsForOp = <Op extends ProtocolOp>(
  op: Op,
): Readonly<Record<string, UpstreamPipeline<Op, UpstreamServices>>> => {
  if (preflightTargetOverride?.op === op) {
    return {
      __preflight__: preflightTargetOverride.pipeline as UpstreamPipeline<Op, UpstreamServices>,
    };
  }
  const registrations = upstreamRegistry.list();
  if (registrations.length === 0) {
    throw new Error(`upstreamRegistry is empty when composing dispatch-upstream for "${op}"`);
  }
  const targets: Record<string, UpstreamPipeline<Op, UpstreamServices>> = {};
  for (const registration of registrations) {
    const pipeline = registration.pipelines[op];
    if (pipeline !== undefined) {
      targets[registration.kind] = pipeline;
    }
  }
  return targets;
};

// Routes upstream execution strictly through registered upstream pipelines in
// `upstreamRegistry` so gateway data-plane stays decoupled from concrete
// `@floway-dev/upstream-*` packages. Callers inject their protocol error
// builder so this branch carries zero protocol-specific error shapes.
export const createDispatchUpstreamStage = <Op extends ProtocolOp>(
  op: Op,
  options: {
    readonly unsupportedUpstreamError: (upstreamKind: string) => Err<OperationError<ProtocolError<Op>>>;
  },
) =>
  defineBranch({
    name: `gateway:${PROTOCOL_OPS[op].slug}:dispatch-upstream`,
    services: service<GatewayServices>(),
    request: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    shortCircuit: {
      response: required<ProtocolOperationResult<Op>>(),
      'outbound.http.dialStartedAt': optional<number>(),
    },
    to: dynamic({
      response: {
        needs: {
          response: required<ProtocolOperationResult<Op>>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
      },
    }),
    execute: async (req, scope) => {
      if (testOverrides !== null) {
        const handler = testOverrides.get(req.upstream.kind)?.[op] as
          | UpstreamDispatchTestHandler<Op>
          | undefined;
        if (handler === undefined) {
          return { response: options.unsupportedUpstreamError(req.upstream.kind) };
        }
        const res = await handler(req as UpstreamDispatchTestRequest<Op>, scope);
        if (!res.response.ok) {
          scope.services.dump?.markUpstreamAttemptError(req.upstream.id);
        }
        return res;
      }
      const target = scope.to[req.upstream.kind];
      if (target === undefined) {
        return { response: options.unsupportedUpstreamError(req.upstream.kind) };
      }
      const res = await target(req);
      if (!res.response.ok) {
        scope.services.dump?.markUpstreamAttemptError(req.upstream.id);
      }
      return res;
    },
  }).to(() => buildUpstreamTargetsForOp(op));
