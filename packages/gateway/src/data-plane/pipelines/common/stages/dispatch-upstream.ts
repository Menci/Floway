import { gatewayCoreSpace } from '../space.ts';
import { dynamic, required } from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentErrorResponse } from '@floway-dev/protocols/gemini-generate-content';
import {
  protocolErrorResponse,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamOpSpace,
  type UpstreamOp,
  type UpstreamPipeline,
  type UpstreamPlugin,
  type UpstreamProtocolError,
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

// Routes upstream execution strictly through the opaque `UpstreamPlugin.pipelines[op]`
// map supplied at platform assembly so gateway data-plane stays decoupled from
// concrete `@floway-dev/upstream-*` packages.
export const createDispatchUpstreamStage = <Op extends UpstreamOp>(
  op: Op,
  options?: DispatchUpstreamStageOptions,
) => {
  const stageName = options?.name ?? `gateway:${UPSTREAM_OPS[op].slug}:dispatch-upstream`;

  return gatewayCoreSpace(op).stage.branch({
    name: stageName,
    request: {
      ...UPSTREAM_REQUEST,
      'inbound.http.headers': required,
    },
    shortCircuit: {
      'outbound.http.head': required,
      response: required,
    },
    to: dynamic({
      space: upstreamOpSpace(op),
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
