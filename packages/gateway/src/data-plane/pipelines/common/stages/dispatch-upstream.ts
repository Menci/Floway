import {
  defineBranch,
  dynamic,
  optional,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentErrorResponse } from '@floway-dev/protocols/gemini-generate-content';
import {
  protocolErrorResponse,
  PROTOCOL_OPS,
  upstreamRegistry,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
  type ProtocolOp,
  type ProtocolOperationError,
  type ProtocolOpMap,
  type UpstreamPipeline,
  type ProtocolError,
  type ProtocolResponse,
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

const unsupportedOpProtocolError = <Op extends ProtocolOp>(
  op: Op,
  upstreamKind: string,
): ProtocolError<Op> => {
  const message = `Upstream kind '${upstreamKind}' does not support operation '${op}'.`;
  if (op === 'anthropicMessages' || op === 'anthropicMessagesCountTokens') {
    const body: AnthropicErrorBody = {
      type: 'error',
      error: { type: 'invalid_request_error', message },
    };
    return body as ProtocolError<Op>;
  }
  if (op === 'geminiGenerateContent' || op === 'geminiGenerateContentCountTokens') {
    const body: GeminiGenerateContentErrorResponse = {
      error: { code: 400, message, status: 'INVALID_ARGUMENT' },
    };
    return body as ProtocolError<Op>;
  }
  const body: OpenAIErrorBody = {
    error: {
      message,
      type: 'invalid_request_error',
      code: 'model_not_supported',
    },
  };
  return body as ProtocolError<Op>;
};

// Routes upstream execution strictly through registered upstream pipelines in
// `upstreamRegistry` so gateway data-plane stays decoupled from concrete
// `@floway-dev/upstream-*` packages.
export const createDispatchUpstreamStage = <Op extends ProtocolOp>(op: Op) =>
  defineBranch({
    name: `gateway:${PROTOCOL_OPS[op].slug}:dispatch-upstream`,
    request: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    shortCircuit: {
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
    },
    to: dynamic({
      response: {
        needs: {
          response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
          'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
      },
    }),
    execute: async (req, scope) => {
      const target = scope.to[req.upstream.kind];
      if (target === undefined) {
        return protocolErrorResponse(400, unsupportedOpProtocolError(op, req.upstream.kind));
      }
      return await target(req);
    },
  }).to(buildUpstreamTargetsForOp(op));
