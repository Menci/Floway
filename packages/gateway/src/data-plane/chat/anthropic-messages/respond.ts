import type { Context } from 'hono';

import { wrapAnthropicMessagesAffinityEgress } from './affinity/egress.ts';
import type { GatewayCtx } from '../../shared/gateway-ctx.ts';
import { serializeSseFrame, serveEarlySse, serveSse, type EarlySseResolution, type SseProtocol } from '../../shared/sse.ts';
import { recordFailedRequest } from '../../shared/telemetry/performance.ts';
import { settle } from '../../shared/telemetry/settle.ts';
import { tokenUsageFromBillableUsage } from '../../shared/telemetry/usage.ts';
import { forwardBufferedUpstreamResponse } from '../../shared/upstream-response.ts';
import { affinityEgressOptions } from '../shared/affinity/index.ts';
import { closeUnusedChatEventStream, eventResultMetadata, jsonResponseInit, observeChatFrames, settleChatSse } from '../shared/respond.ts';
import {
  anthropicMessagesProtocolFrameToSSEFrame,
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  collectAnthropicMessagesProtocolEventsToResult,
  isAnthropicMessagesErrorEvent,
} from '@floway-dev/protocols/anthropic-messages';
import type { AnthropicMessagesErrorEventEx, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { eventFrame, type ProtocolFrame, sseFrame } from '@floway-dev/protocols/common';
import { decodeResponseBody, type ExecuteResult, type PlainResult, type InternalDebugError, internalDebugErrorFields, toInternalDebugError } from '@floway-dev/upstream';

// Renders an upstream Anthropic Messages result into the client HTTP/SSE response. An
// error-typed result is a pre-stream failure and always answers as HTTP; an
// events result drains to one JSON body (non-streaming) or is proxied frame by
// frame (streaming).
export const respondAnthropicMessages = async (
  c: Context,
  result: ExecuteResult<ProtocolFrame<AnthropicMessagesStreamEventEx>> | PlainResult,
  wantsStream: boolean,
  ctx: GatewayCtx,
): Promise<Response> => {
  if (result.type === 'api-error') {
    recordFailedRequest(ctx, result.performance);
    ctx.dump?.error(result.source, result.upstreamId);
    return forwardBufferedUpstreamResponse(result);
  }

  if (result.type === 'internal-error') {
    recordFailedRequest(ctx, result.performance);
    ctx.dump?.failed(result.error.message);
    return internalAnthropicMessagesErrorResponse(result.http, result.error);
  }

  if (result.type === 'plain') {
    if (result.http.status >= 400) {
      ctx.dump?.error(result.upstreamId !== undefined ? 'upstream' : 'gateway', result.upstreamId);
    }
    return forwardBufferedUpstreamResponse(result);
  }

  const frames = wrapAnthropicMessagesAffinityEgress(observeChatFrames(result.events, ctx), affinityEgressOptions(ctx));

  if (!wantsStream) {
    try {
      const response = await collectAnthropicMessagesProtocolEventsToResult(frames);
      const metadata = await eventResultMetadata(result);
      const usage = tokenUsageFromBillableUsage(metadata.billableUsage);
      ctx.dump?.success(metadata.modelIdentity, usage);
      settle(ctx, metadata.performance, metadata.modelIdentity, usage, false);
      return Response.json(response, jsonResponseInit(result.http));
    } catch (error) {
      ctx.dump?.failed(error);
      if (error instanceof Error && isAnthropicMessagesErrorEvent(error.cause)) {
        const metadata = await eventResultMetadata(result);
        const usage = tokenUsageFromBillableUsage(metadata.billableUsage);
        ctx.dump?.success(metadata.modelIdentity, usage);
        settle(ctx, metadata.performance, metadata.modelIdentity, usage, true);
        return Response.json(error.cause, {
          ...jsonResponseInit(result.http),
          status: anthropicMessagesErrorHttpStatus(error.cause),
        });
      }
      recordFailedRequest(ctx, result.performance);
      return internalAnthropicMessagesErrorResponse({ status: 502 }, toInternalDebugError(error));
    }
  }

  return serveSse(c, {
    http: result.http,
    events: frames,
    keepAlive: sseFrame(JSON.stringify({ type: 'ping' }), 'ping'),
    downstreamAbortController: ctx.downstreamAbortController,
    protocol: anthropicMessagesSseProtocol(ctx),
    settle: outcome => settleChatSse(ctx, result, outcome),
  });
};

export const respondAnthropicMessagesEarlySse = (
  c: Context,
  open: () => Promise<ExecuteResult<ProtocolFrame<AnthropicMessagesStreamEventEx>> | PlainResult>,
  ctx: GatewayCtx,
): Promise<Response> => serveEarlySse(c, {
  keepAlive: sseFrame(JSON.stringify({ type: 'ping' }), 'ping'),
  downstreamAbortController: ctx.downstreamAbortController,
  open,
  respondBeforeCommit: result => respondAnthropicMessages(c, result, true, ctx),
  resolve: (result): EarlySseResolution<ProtocolFrame<AnthropicMessagesStreamEventEx>> => {
    if (result.type === 'api-error') {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.error(result.source, result.upstreamId);
      return {
        type: 'error',
        frames: anthropicBufferedErrorSseFrames(ctx, result.http.status, result.body),
        settle: () => {},
      };
    }
    if (result.type === 'internal-error') {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.failed(result.error.message);
      return {
        type: 'error',
        frames: anthropicInternalErrorSseFrames(ctx, result.error),
        settle: () => {},
      };
    }
    if (result.type === 'plain') {
      recordFailedRequest(ctx, ctx.attempt.telemetry);
      ctx.dump?.error(result.upstreamId !== undefined ? 'upstream' : 'gateway', result.upstreamId);
      return {
        type: 'error',
        frames: anthropicBufferedErrorSseFrames(ctx, result.http.status, result.body),
        settle: () => {},
      };
    }
    const frames = wrapAnthropicMessagesAffinityEgress(observeChatFrames(result.events, ctx), affinityEgressOptions(ctx));
    return {
      type: 'stream',
      events: frames,
      protocol: anthropicMessagesSseProtocol(ctx),
      settle: outcome => settleChatSse(ctx, result, outcome),
    };
  },
  onOpenError: error => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed(error);
    return {
      frames: anthropicInternalErrorSseFrames(ctx, toInternalDebugError(error)),
      settle: () => {},
    };
  },
  onCancelledBeforeOpen: result => closeUnusedChatEventStream(result),
  onCancelledDuringOpen: () => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed('Downstream cancelled the SSE response');
  },
});

const anthropicMessagesSseProtocol = (ctx: GatewayCtx): SseProtocol<ProtocolFrame<AnthropicMessagesStreamEventEx>> => ({
  encode: frame => {
    const output = anthropicMessagesProtocolFrameToSSEFrame(frame);
    const wire = output === null ? null : serializeSseFrame(output);
    if (frame.type === 'event') {
      if (frame.event.type === 'message_stop') return { wire, end: { type: 'completed' } };
      if (frame.event.type === 'error') return { wire, end: { type: 'protocol-error' } };
    }
    return { wire };
  },
  eof: () => ({ type: 'premature-eof', error: new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE) }),
  failure: error => anthropicInternalErrorSseFrames(ctx, toInternalDebugError(error)),
});

// Anthropic documents each Messages API error type with its HTTP status, and
// `@anthropic-ai/sdk` maps those statuses to typed error subclasses.
// https://platform.claude.com/docs/en/api/errors#http-errors
// https://github.com/anthropics/anthropic-sdk-typescript/blob/e63850c48d2718df49897f5767f754b91d3d45c2/src/core/error.ts#L344-L362
const ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['authentication_error', 401],
  ['billing_error', 402],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['request_too_large', 413],
  ['rate_limit_error', 429],
  ['api_error', 500],
  ['timeout_error', 504],
  ['overloaded_error', 529],
]);

const anthropicMessagesErrorHttpStatus = (event: AnthropicMessagesErrorEventEx): number =>
  ERROR_HTTP_STATUS.get(event.error.type) ?? 502;

const HTTP_STATUS_TO_ANTHROPIC_ERROR_TYPE = new Map<number, string>([
  [400, 'invalid_request_error'],
  [401, 'authentication_error'],
  [402, 'billing_error'],
  [403, 'permission_error'],
  [404, 'not_found_error'],
  [409, 'conflict_error'],
  [413, 'request_too_large'],
  [429, 'rate_limit_error'],
  [504, 'timeout_error'],
  [529, 'overloaded_error'],
]);

const anthropicInternalErrorSseFrames = (ctx: GatewayCtx, error: InternalDebugError): readonly [string] => {
  // Anthropic's SSE error body uses its Messages API error types.
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/shared.ts#L247-L255
  const payload = internalAnthropicMessagesErrorPayload(error);
  const event = { ...payload, error: { ...payload.error, type: 'api_error' } };
  ctx.dump?.frame(eventFrame(event));
  return [serializeSseFrame(sseFrame(JSON.stringify(event), 'error'))] as const;
};

const anthropicBufferedErrorSseFrames = (
  ctx: GatewayCtx,
  status: number,
  body: Uint8Array | null,
): readonly [string] => {
  const decoded = decodeResponseBody(body).trim();
  if (decoded.length > 0) {
    try {
      const parsed: unknown = JSON.parse(decoded);
      if (isAnthropicMessagesErrorEvent(parsed)) {
        ctx.dump?.frame(eventFrame(parsed));
        return [serializeSseFrame(sseFrame(JSON.stringify(parsed), 'error'))] as const;
      }
    } catch {
      // Non-JSON upstream bodies are wrapped into an Anthropic error event below.
    }
  }
  const event = {
    type: 'error',
    error: {
      type: HTTP_STATUS_TO_ANTHROPIC_ERROR_TYPE.get(status) ?? 'api_error',
      message: decoded || `Upstream returned HTTP ${status}.`,
    },
  };
  ctx.dump?.frame(eventFrame(event));
  return [serializeSseFrame(sseFrame(JSON.stringify(event), 'error'))] as const;
};

const internalAnthropicMessagesErrorPayload = (error: InternalDebugError) => ({
  type: 'error',
  error: {
    type: error.type,
    message: error.message,
    provider_specific_fields: internalDebugErrorFields(error),
  },
});

const internalAnthropicMessagesErrorResponse = (http: ResponseInit, error: InternalDebugError): Response => Response.json(internalAnthropicMessagesErrorPayload(error), http);
