import { gatewayCoreSpace } from '../space.ts';
import { dynamic, err, required } from '@floway-dev/pipeline';
import {
  jsonProtocolError,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamOp,
  type UpstreamOpSpace,
  type UpstreamPipeline,
  type UpstreamPlugin,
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
  readonly billable: boolean;
}

export const createDispatchUpstreamStage = <Op extends UpstreamOp>(
  op: Op,
  options: DispatchUpstreamStageOptions,
) => {
  const space = gatewayCoreSpace(op);
  const upstreamSpace = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:dispatch-upstream`;

  if (!options.billable) {
    return space.stage.branch({
      name: stageName,
      request: UPSTREAM_PIPELINE_REQUEST,
      shortCircuit: {
        'http.head': required,
        response: required,
      },
      to: dynamic({
        space: upstreamSpace,
        response: {
          needs: UPSTREAM_PIPELINE_RESPONSE,
          consumes: ['usageModelKey'],
        },
      }),
      execute: async (req, scope) => {
        const target = scope.to[req.upstream.kind];
        if (target === undefined) {
          return {
            'http.head': null,
            response: err(jsonProtocolError(
              400,
              {
                error: {
                  message: `Upstream kind '${req.upstream.kind}' does not support operation '${op}'.`,
                  type: 'invalid_request_error',
                },
              },
              'local',
            )),
          };
        }
        const res = await target(req);
        const { usageModelKey: _omitted, ...rest } = res;
        return rest;
      },
    });
  }

  return space.stage.branch({
    name: stageName,
    request: UPSTREAM_PIPELINE_REQUEST,
    shortCircuit: {
      'http.head': required,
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
          'http.head': null,
          response: err(jsonProtocolError(
            400,
            {
              error: {
                message: `Upstream kind '${req.upstream.kind}' does not support operation '${op}'.`,
                type: 'invalid_request_error',
              },
            },
            'local',
          )),
        };
      }
      return await target(req);
    },
  });
};
