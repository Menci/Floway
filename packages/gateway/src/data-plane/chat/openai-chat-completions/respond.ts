import type { Context } from 'hono';

import { wrapOpenAIChatCompletionsAffinityEgress } from './affinity/egress.ts';
import type { GatewayCtx } from '../../shared/gateway-ctx.ts';
import { openaiBufferedErrorSseFrames, openaiInternalErrorPayload, openaiInternalErrorSseFrames, openaiSseFailure } from '../../shared/openai-errors.ts';
import { serializeSseFrame, serveEarlySse, serveSse, type EarlySseResolution, type SseProtocol } from '../../shared/sse.ts';
import { recordFailedRequest } from '../../shared/telemetry/performance.ts';
import { settle } from '../../shared/telemetry/settle.ts';
import { tokenUsageFromBillableUsage } from '../../shared/telemetry/usage.ts';
import { forwardBufferedUpstreamResponse } from '../../shared/upstream-response.ts';
import { affinityEgressOptions } from '../shared/affinity/index.ts';
import { closeUnusedChatEventStream, eventResultMetadata, jsonResponseInit, observeChatFrames, settleChatSse } from '../shared/respond.ts';
import { type ProtocolFrame, sseCommentFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { openaiChatCompletionsProtocolFrameToSSEFrame, collectOpenAIChatCompletionsProtocolEventsToResult, isOpenAIChatCompletionsTerminalFinishReason, openaiChatCompletionsErrorPayloadMessage } from '@floway-dev/protocols/openai-chat-completions';
import { type ExecuteResult, type PlainResult, type InternalDebugError, toInternalDebugError } from '@floway-dev/upstream';

export const respondOpenAIChatCompletions = async (
  c: Context,
  result: ExecuteResult<ProtocolFrame<OpenAIChatCompletionsStreamEvent>> | PlainResult,
  wantsStream: boolean,
  includeUsageChunk: boolean,
  ctx: GatewayCtx,
  expectedChoices = 1,
): Promise<Response> => {
  if (result.type === 'api-error') {
    recordFailedRequest(ctx, result.performance);
    ctx.dump?.error(result.source, result.upstreamId);
    return forwardBufferedUpstreamResponse(result);
  }

  if (result.type === 'internal-error') {
    recordFailedRequest(ctx, result.performance);
    ctx.dump?.failed(result.error.message);
    return internalOpenAIChatCompletionsErrorResponse(result.http, result.error);
  }

  if (result.type === 'plain') {
    if (result.http.status >= 400) {
      ctx.dump?.error(result.upstreamId !== undefined ? 'upstream' : 'gateway', result.upstreamId);
    }
    return forwardBufferedUpstreamResponse(result);
  }

  const frames = wrapOpenAIChatCompletionsAffinityEgress(observeChatFrames(result.events, ctx), affinityEgressOptions(ctx));

  if (!wantsStream) {
    try {
      const response = await collectOpenAIChatCompletionsProtocolEventsToResult(frames);
      const metadata = await eventResultMetadata(result);
      const usage = tokenUsageFromBillableUsage(metadata.billableUsage);
      ctx.dump?.success(metadata.modelIdentity, usage);
      settle(ctx, metadata.performance, metadata.modelIdentity, usage, false);
      return Response.json(response, jsonResponseInit(result.http));
    } catch (error) {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.failed(error);
      return internalOpenAIChatCompletionsErrorResponse({ status: 502 }, toInternalDebugError(error));
    }
  }

  return serveSse(c, {
    http: result.http,
    events: frames,
    keepAlive: sseCommentFrame('keepalive'),
    downstreamAbortController: ctx.downstreamAbortController,
    protocol: openaiChatCompletionsSseProtocol(ctx, includeUsageChunk, expectedChoices),
    settle: outcome => settleChatSse(ctx, result, outcome),
  });
};

export const respondOpenAIChatCompletionsEarlySse = (
  c: Context,
  open: () => Promise<ExecuteResult<ProtocolFrame<OpenAIChatCompletionsStreamEvent>> | PlainResult>,
  includeUsageChunk: boolean,
  ctx: GatewayCtx,
  expectedChoices = 1,
): Promise<Response> => serveEarlySse(c, {
  keepAlive: sseCommentFrame('keepalive'),
  downstreamAbortController: ctx.downstreamAbortController,
  open,
  respondBeforeCommit: result => respondOpenAIChatCompletions(c, result, true, includeUsageChunk, ctx, expectedChoices),
  resolve: (result): EarlySseResolution<ProtocolFrame<OpenAIChatCompletionsStreamEvent>> => {
    if (result.type === 'api-error') {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.error(result.source, result.upstreamId);
      return {
        type: 'error',
        frames: openaiBufferedErrorSseFrames(ctx, result.http.status, result.body, `Upstream returned HTTP ${result.http.status}.`),
        settle: () => {},
      };
    }
    if (result.type === 'internal-error') {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.failed(result.error.message);
      return {
        type: 'error',
        frames: openaiInternalErrorSseFrames(ctx, result.error),
        settle: () => {},
      };
    }
    if (result.type === 'plain') {
      recordFailedRequest(ctx, ctx.attempt.telemetry);
      ctx.dump?.error(result.upstreamId !== undefined ? 'upstream' : 'gateway', result.upstreamId);
      return {
        type: 'error',
        frames: openaiBufferedErrorSseFrames(ctx, result.http.status, result.body, `Upstream returned HTTP ${result.http.status}.`),
        settle: () => {},
      };
    }
    const frames = wrapOpenAIChatCompletionsAffinityEgress(observeChatFrames(result.events, ctx), affinityEgressOptions(ctx));
    return {
      type: 'stream',
      events: frames,
      protocol: openaiChatCompletionsSseProtocol(ctx, includeUsageChunk, expectedChoices),
      settle: outcome => settleChatSse(ctx, result, outcome),
    };
  },
  onOpenError: error => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed(error);
    return { frames: openaiSseFailure(ctx, error), settle: () => {} };
  },
  onCancelledBeforeOpen: result => closeUnusedChatEventStream(result),
  onCancelledDuringOpen: () => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed('Downstream cancelled the SSE response');
  },
});

const openaiChatCompletionsSseProtocol = (
  ctx: GatewayCtx,
  includeUsageChunk: boolean,
  expectedChoices: number,
): SseProtocol<ProtocolFrame<OpenAIChatCompletionsStreamEvent>> => {
  const finishedChoices = new Set<number>();
  return {
    encode: frame => {
      const output = openaiChatCompletionsProtocolFrameToSSEFrame(frame, { includeUsageChunk });
      const wire = output === null ? null : serializeSseFrame(output);
      if (frame.type === 'done') return { wire, end: { type: 'completed' } };
      if (openaiChatCompletionsErrorPayloadMessage(frame.event) !== null) return { wire, end: { type: 'protocol-error' } };
      for (const { index, finish_reason: reason } of frame.event.choices) {
        if (isOpenAIChatCompletionsTerminalFinishReason(reason) && Number.isInteger(index) && index >= 0 && index < expectedChoices) finishedChoices.add(index);
      }
      return { wire };
    },
    eof: () => finishedChoices.size === expectedChoices
      ? { type: 'completed' }
      : { type: 'premature-eof', error: new Error('OpenAI Chat Completions stream ended before all choices finished.') },
    failure: error => openaiSseFailure(ctx, error),
  };
};

const internalOpenAIChatCompletionsErrorResponse = (http: ResponseInit, error: InternalDebugError): Response => Response.json(openaiInternalErrorPayload(error), http);
