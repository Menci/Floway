import type { Context } from 'hono';

import { wrapGeminiGenerateContentAffinityEgress } from './affinity/egress.ts';
import { geminiGenerateContentInternalErrorPayload, geminiGenerateContentRpcErrorPayload, googleRpcHttpStatusCode, isGeminiGenerateContentErrorResponse } from './errors.ts';
import type { GatewayCtx } from '../../shared/gateway-ctx.ts';
import { serializeSseFrame, serveEarlySse, serveSse, type EarlySseResolution } from '../../shared/sse.ts';
import { recordFailedRequest } from '../../shared/telemetry/performance.ts';
import { settle } from '../../shared/telemetry/settle.ts';
import { tokenUsageFromBillableUsage } from '../../shared/telemetry/usage.ts';
import { forwardBufferedUpstreamResponse } from '../../shared/upstream-response.ts';
import { affinityEgressOptions } from '../shared/affinity/index.ts';
import { closeUnusedChatEventStream, eventResultMetadata, jsonResponseInit, observeChatFrames, settleChatSse } from '../shared/respond.ts';
import { eventFrame, type ProtocolFrame, sseRawFrame } from '@floway-dev/protocols/common';
import { geminiGenerateContentProtocolFrameToSSEFrame, GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE, createGeminiGenerateContentCandidateCompletion, isGeminiGenerateContentErrorEvent, isGeminiGenerateContentTerminalEvent, collectGeminiGenerateContentProtocolEventsToResult } from '@floway-dev/protocols/gemini-generate-content';
import type { GeminiGenerateContentErrorResponse, GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import { decodeResponseBody, type ExecuteResult, type PlainResult, toInternalDebugError } from '@floway-dev/upstream';

// Renders an upstream Gemini generateContent result into the client HTTP/SSE response, in the
// Google-RPC error envelope. An error-typed result is a pre-stream failure and
// always answers as HTTP; an events result drains to one JSON body
// (non-streaming) or is proxied frame by frame (streaming).
export const respondGeminiGenerateContent = async (
  c: Context,
  result: ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>> | PlainResult,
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
    return Response.json(geminiGenerateContentInternalErrorPayload(result.http.status, result.error), result.http);
  }

  if (result.type === 'plain') {
    if (result.http.status >= 400) {
      ctx.dump?.error(result.upstreamId !== undefined ? 'upstream' : 'gateway', result.upstreamId);
    }
    return forwardBufferedUpstreamResponse(result);
  }

  if (!wantsStream) {
    const observed = observeChatFrames(result.events, ctx);
    const affinity = affinityEgressOptions(ctx);
    try {
      const response = await collectGeminiGenerateContentProtocolEventsToResult(wrapGeminiGenerateContentAffinityEgress(observed, affinity));
      const metadata = await eventResultMetadata(result);
      const usage = tokenUsageFromBillableUsage(metadata.billableUsage);
      ctx.dump?.success(metadata.modelIdentity, usage);
      settle(ctx, metadata.performance, metadata.modelIdentity, usage, false);
      return Response.json(response, jsonResponseInit(result.http));
    } catch (error) {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.failed(error);
      return geminiGenerateContentCollectErrorResponse(error);
    }
  }

  const stream = buildGeminiGenerateContentSseStream(result, ctx);
  return serveSse(c, {
    http: result.http,
    events: stream.events,
    // GenerateContent defines no keep-alive event, and Google's Go SDK rejects
    // SSE comments: every `\n\n`-delimited block must start with `data:`,
    // except an empty one, which it skips. A whole empty event is the only
    // idle write that every official SDK accepts.
    // https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
    // https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
    keepAlive: sseRawFrame('\n\n'),
    downstreamAbortController: ctx.downstreamAbortController,
    protocol: stream.protocol,
    settle: stream.settle,
  });
};

export const respondGeminiGenerateContentEarlySse = (
  c: Context,
  open: () => Promise<ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>> | PlainResult>,
  ctx: GatewayCtx,
): Promise<Response> => serveEarlySse(c, {
  keepAlive: sseRawFrame('\n\n'),
  downstreamAbortController: ctx.downstreamAbortController,
  open,
  respondBeforeCommit: result => respondGeminiGenerateContent(c, result, true, ctx),
  resolve: (result): EarlySseResolution<ProtocolFrame<GeminiGenerateContentStreamEvent>> => {
    if (result.type === 'api-error') {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.error(result.source, result.upstreamId);
      return {
        type: 'error',
        frames: geminiBufferedErrorSseFrames(ctx, result.http.status, result.body),
        settle: () => {},
      };
    }
    if (result.type === 'internal-error') {
      recordFailedRequest(ctx, result.performance);
      ctx.dump?.failed(result.error.message);
      const payload = geminiGenerateContentInternalErrorPayload(googleRpcHttpStatusCode(result.http.status), result.error);
      return {
        type: 'error',
        frames: emitGeminiErrorSseFrames(ctx, payload),
        settle: () => {},
      };
    }
    if (result.type === 'plain') {
      recordFailedRequest(ctx, ctx.attempt.telemetry);
      ctx.dump?.error(result.upstreamId !== undefined ? 'upstream' : 'gateway', result.upstreamId);
      return {
        type: 'error',
        frames: geminiBufferedErrorSseFrames(ctx, result.http.status, result.body),
        settle: () => {},
      };
    }
    const stream = buildGeminiGenerateContentSseStream(result, ctx);
    return {
      type: 'stream',
      events: stream.events,
      protocol: stream.protocol,
      settle: stream.settle,
    };
  },
  onOpenError: error => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed(error);
    const payload = caughtGeminiGenerateContentErrorEvent(error) ?? geminiGenerateContentInternalRpcErrorPayload(500, error);
    return { frames: emitGeminiErrorSseFrames(ctx, payload), settle: () => {} };
  },
  onCancelledBeforeOpen: result => closeUnusedChatEventStream(result),
  onCancelledDuringOpen: () => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed('Downstream cancelled the SSE response');
  },
});

const emitGeminiErrorSseFrames = (
  ctx: GatewayCtx,
  payload: GeminiGenerateContentErrorResponse,
): readonly [string] => {
  const frame = eventFrame(payload);
  ctx.dump?.frame(frame);
  return [serializeSseFrame(geminiGenerateContentProtocolFrameToSSEFrame(frame)!)] as const;
};

const geminiBufferedErrorSseFrames = (
  ctx: GatewayCtx,
  status: number,
  body: Uint8Array | null,
): readonly [string] => {
  const decoded = decodeResponseBody(body).trim();
  if (decoded.length > 0) {
    try {
      const parsed: unknown = JSON.parse(decoded);
      const unwrapped = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
      if (isGeminiGenerateContentErrorResponse(unwrapped)) {
        return emitGeminiErrorSseFrames(ctx, unwrapped);
      }
    } catch {
      // Non-JSON upstream bodies are wrapped into a Google RPC error below.
    }
  }
  return emitGeminiErrorSseFrames(
    ctx,
    geminiGenerateContentRpcErrorPayload(status, decoded || `Upstream returned HTTP ${status}.`),
  );
};

const buildGeminiGenerateContentSseStream = (
  result: Extract<ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>>, { type: 'events' }>,
  ctx: GatewayCtx,
) => {
  const observed = observeChatFrames(result.events, ctx);
  const affinity = affinityEgressOptions(ctx);
  const completion = createGeminiGenerateContentCandidateCompletion();
  let upstreamTerminal: ReturnType<typeof geminiSseTerminal>;
  // Affinity can hold a frame while looking ahead. Cancellation settles what
  // the upstream finished, including candidates the wrapper has buffered.
  const upstream = (async function* () {
    for await (const frame of observed) {
      if (frame.type === 'done') {
        if (completion.isComplete()) yield frame;
        return;
      }
      upstreamTerminal = geminiSseTerminal(frame.event);
      if (upstreamTerminal === undefined) completion.observe(frame.event);
      yield frame;
      if (upstreamTerminal !== undefined) return;
    }
  })();
  const upstreamCompleted = () => upstreamTerminal === 'completed' || (upstreamTerminal === undefined && completion.isComplete());

  return {
    events: wrapGeminiGenerateContentAffinityEgress(upstream, affinity),
    protocol: {
      encode: (frame: ProtocolFrame<GeminiGenerateContentStreamEvent>) => {
        if (frame.type === 'done') return { wire: null, end: { type: 'completed' as const } };
        const output = geminiGenerateContentProtocolFrameToSSEFrame(frame);
        const wire = output === null ? null : serializeSseFrame(output);
        const terminal = geminiSseTerminal(frame.event);
        return terminal === undefined ? { wire } : { wire, end: { type: terminal } };
      },
      eof: () => upstreamCompleted()
        ? { type: 'completed' as const }
        : { type: 'premature-eof' as const, error: new Error(GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE) },
      failure: (error: unknown) => emitGeminiErrorSseFrames(
        ctx,
        caughtGeminiGenerateContentErrorEvent(error) ?? geminiGenerateContentInternalRpcErrorPayload(500, error),
      ),
    },
    settle: (outcome: Parameters<typeof settleChatSse>[2]) =>
      settleChatSse(ctx, result, outcome.type === 'cancelled' && upstreamCompleted() ? { type: 'completed' } : outcome),
  };
};

const geminiSseTerminal = (event: GeminiGenerateContentStreamEvent): 'completed' | 'protocol-error' | undefined => {
  if (isGeminiGenerateContentErrorEvent(event)) return 'protocol-error';
  if (isGeminiGenerateContentTerminalEvent(event)) return 'completed';
  return undefined;
};

// --- error rendering: Google-RPC envelope ---

const geminiGenerateContentInternalRpcErrorPayload = (status: number, error: unknown): GeminiGenerateContentErrorResponse =>
  geminiGenerateContentInternalErrorPayload(googleRpcHttpStatusCode(status), toInternalDebugError(error));

// Response builders. The count_tokens path under `http.ts` reuses them
// alongside the error renderer for its synthesized JSON envelope.
export const geminiGenerateContentRpcErrorResponse = (status: number, message: string): Response => {
  const payload = geminiGenerateContentRpcErrorPayload(status, message);
  return Response.json(payload, { status: payload.error.code });
};

export const geminiGenerateContentInternalRpcErrorResponse = (status: number, error: unknown): Response => {
  const payload = geminiGenerateContentInternalRpcErrorPayload(status, error);
  return Response.json(payload, { status: payload.error.code });
};

const geminiGenerateContentCollectErrorResponse = (error: unknown): Response => {
  const geminiGenerateContentError = caughtGeminiGenerateContentErrorEvent(error);
  return geminiGenerateContentError
    ? Response.json(geminiGenerateContentError, { status: googleRpcHttpStatusCode(geminiGenerateContentError.error.code) })
    : geminiGenerateContentInternalRpcErrorResponse(502, error);
};

const caughtGeminiGenerateContentErrorEvent = (error: unknown): GeminiGenerateContentErrorResponse | null => {
  if (!(error instanceof Error)) return null;
  return isGeminiGenerateContentErrorResponse(error.cause) ? error.cause : null;
};
