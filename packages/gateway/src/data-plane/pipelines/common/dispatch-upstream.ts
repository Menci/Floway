import { defineGatewayOpFacts } from './facts.ts';
import { dynamic, required } from '@floway-dev/pipeline';
import {
  jsonProtocolError,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  type UpstreamOp,
  type UpstreamOutcome,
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
  const space = defineGatewayOpFacts<Op>();
  const stageName = options.name ?? `gateway:dispatch-upstream:${op}`;

  if (!options.billable) {
    return space.defineStage({
      name: stageName,
      request: {
        needs: UPSTREAM_PIPELINE_ENTRY,
      },
      return: {
        http: required,
        outcome: required,
      },
      into: dynamic({
        response: {
          needs: UPSTREAM_PIPELINE_EXIT,
          consumes: ['usageModelKey'],
        },
      }),
      execute: async (facts, scope) => {
        const target = scope.into[facts.upstream.kind];
        if (target === undefined) {
          return {
            http: null,
            outcome: {
              kind: 'error',
              error: jsonProtocolError(
                400,
                {
                  error: {
                    message: `Upstream kind '${facts.upstream.kind}' does not support operation '${op}'.`,
                    type: 'invalid_request_error',
                  },
                },
                'local',
              ),
            } as UpstreamOutcome<Op>,
          };
        }
        const answer = await target(facts);
        const { usageModelKey: _omitted, ...rest } = answer;
        return rest;
      },
    });
  }

  return space.defineStage({
    name: stageName,
    request: {
      needs: UPSTREAM_PIPELINE_ENTRY,
    },
    return: {
      http: required,
      outcome: required,
    },
    into: dynamic({
      response: {
        needs: UPSTREAM_PIPELINE_EXIT,
      },
    }),
    execute: async (facts, scope) => {
      const target = scope.into[facts.upstream.kind];
      if (target === undefined) {
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: jsonProtocolError(
              400,
              {
                error: {
                  message: `Upstream kind '${facts.upstream.kind}' does not support operation '${op}'.`,
                  type: 'invalid_request_error',
                },
              },
              'local',
            ),
          } as UpstreamOutcome<Op>,
        };
      }
      return await target(facts);
    },
  });
};
