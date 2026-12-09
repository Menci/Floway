import type {
  GatewayCoreOpBaseRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../space.ts';
import { defineSpace, dynamic, err, required } from '@floway-dev/pipeline';
import {
  jsonUpstreamError,
  UPSTREAM_OP_SLUG,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamOp,
  type UpstreamOpBaseRequest,
  type UpstreamPipeline,
  type UpstreamPlugin,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const buildUpstreamTargetsForOp = <Op extends UpstreamOp>(
  plugins: readonly UpstreamPlugin[],
  op: Op,
): Readonly<Record<string, UpstreamPipeline<Op, UpstreamServices>>> => {
  const targets: Record<string, UpstreamPipeline<Op, UpstreamServices>> = {};
  for (const plugin of plugins) {
    const pipeline = plugin.pipelines[op];
    if (pipeline !== undefined) {
      targets[plugin.kind] = pipeline;
    }
  }
  return targets;
};

export interface DispatchUpstreamStageOptions {
  readonly name?: string;
}

export const createDispatchUpstreamStage = <Op extends UpstreamOp>(
  op: Op,
  options?: DispatchUpstreamStageOptions,
) => {
  const space = defineSpace<
    GatewayCoreOpBaseRequest<Op>,
    GatewayCoreOpResponse<Op>,
    GatewayServices
  >();
  const upstreamSpace = defineSpace<
    UpstreamOpBaseRequest<Op>,
    UpstreamResponse<Op>,
    UpstreamServices
  >();
  const stageName = options?.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:dispatch-upstream`;

  return space.stage.branch({
    name: stageName,
    request: UPSTREAM_OPEN_REQUEST,
    shortCircuit: {
      response: required,
    },
    to: dynamic({
      space: upstreamSpace,
      response: {
        needs: UPSTREAM_PIPELINE_RESPONSE,
      },
    }),
    execute: async (req, scope) => {
      const target = scope.to[req.upstream.kind];
      if (target === undefined) {
        return {
          response: err(jsonUpstreamError('rejected', 400, {
            error: {
              message: `Upstream kind '${req.upstream.kind}' does not support operation '${op}'.`,
              type: 'invalid_request_error',
            },
          })),
        };
      }
      return await target(req);
    },
  });
};
