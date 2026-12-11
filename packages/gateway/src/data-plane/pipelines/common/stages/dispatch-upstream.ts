import {
  defineBranch,
  dynamic,
  optional,
  required,
  type Err,
  type HttpHeaders,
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

const buildUpstreamTargetsForOp = <Op extends ProtocolOp>(
  op: Op,
): Readonly<Record<string, UpstreamPipeline<Op, UpstreamServices>>> => {
  const targets: Record<string, UpstreamPipeline<Op, UpstreamServices>> = {};
  for (const registration of upstreamRegistry.list()) {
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
    request: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    shortCircuit: {
      response: required<ProtocolOperationResult<Op>>(),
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
      const target = scope.to[req.upstream.kind];
      if (target === undefined) {
        return { response: options.unsupportedUpstreamError(req.upstream.kind) };
      }
      return await target(req);
    },
  }).to(buildUpstreamTargetsForOp(op));
