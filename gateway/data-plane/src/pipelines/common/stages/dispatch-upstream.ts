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
  readonly 'outbound.dialStartedAt'?: number;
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

const buildUpstreamTargetsForOp = <Op extends ProtocolOp>(
  op: Op,
): Readonly<Record<string, UpstreamPipeline<Op, UpstreamServices>>> => {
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
      'outbound.dialStartedAt': optional<number>(),
    },
    to: dynamic({
      response: {
        needs: {
          response: required<ProtocolOperationResult<Op>>(),
          'outbound.dialStartedAt': optional<number>(),
        },
      },
    }),
    execute: async (req, scope) => {
      let res: UpstreamDispatchTestResponse<Op>;
      if (testOverrides !== null) {
        const handler = testOverrides.get(req.upstream.kind)?.[op] as
          | UpstreamDispatchTestHandler<Op>
          | undefined;
        if (handler === undefined) {
          return { response: options.unsupportedUpstreamError(req.upstream.kind) };
        }
        await scope.services.wsDispatch?.prepareForDispatch({
          upstreamId: req.upstream.id,
          upstreamVersion: req.upstream.version,
          op,
        });
        res = await handler(req as UpstreamDispatchTestRequest<Op>, scope);
      } else {
        const target = scope.to[req.upstream.kind];
        if (target === undefined) {
          return { response: options.unsupportedUpstreamError(req.upstream.kind) };
        }
        await scope.services.wsDispatch?.prepareForDispatch({
          upstreamId: req.upstream.id,
          upstreamVersion: req.upstream.version,
          op,
        });
        res = await target(req);
      }
      if (!res.response.ok) {
        scope.services.dump?.markUpstreamAttemptError(req.upstream.id);
      }
      return res;
    },
  }).to(() => buildUpstreamTargetsForOp(op));
