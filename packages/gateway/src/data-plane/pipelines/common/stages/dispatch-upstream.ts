import { protocolErrorResponse } from '../lib/errors.ts';
import type {
  GatewayCoreOpBaseRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../space.ts';
import { defineSpace, dynamic, required } from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentErrorResponse } from '@floway-dev/protocols/gemini-generate-content';
import {
  UPSTREAM_OP_SLUG,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamOp,
  type UpstreamOpBaseRequest,
  type UpstreamPipeline,
  type UpstreamPlugin,
  type UpstreamProtocolError,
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

const unsupportedOpProtocolError = <Op extends UpstreamOp>(
  op: Op,
  upstreamKind: string,
): UpstreamProtocolError<Op> => {
  const message = `Upstream kind '${upstreamKind}' does not support operation '${op}'.`;
  if (op === 'anthropicMessages' || op === 'anthropicMessagesCountTokens') {
    const body: AnthropicErrorBody = {
      type: 'error',
      error: { type: 'invalid_request_error', message },
    };
    return body as UpstreamProtocolError<Op>;
  }
  if (op === 'geminiGenerateContent' || op === 'geminiGenerateContentCountTokens') {
    const body: GeminiGenerateContentErrorResponse = {
      error: { code: 400, message, status: 'INVALID_ARGUMENT' },
    };
    return body as UpstreamProtocolError<Op>;
  }
  const body: OpenAIErrorBody = {
    error: {
      message,
      type: 'invalid_request_error',
      code: 'model_not_supported',
    },
  };
  return body as UpstreamProtocolError<Op>;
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
      'outbound.http.head': required,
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
        return protocolErrorResponse(400, unsupportedOpProtocolError(op, req.upstream.kind));
      }
      return await target(req);
    },
  });
};
