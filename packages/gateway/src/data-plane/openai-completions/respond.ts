import type { TokenUsage } from '../../repo/types.ts';
import type { GatewayCtx } from '../shared/gateway-ctx.ts';
import { isOpenAIErrorPayload, openaiBufferedErrorSseFrames, openaiSseFailure } from '../shared/openai-errors.ts';
import { passthroughApiError, type PassthroughEarlySseContext, type PassthroughResponseStrategyContext } from '../shared/passthrough-serve.ts';
import { serializeSseFrame, serveEarlySse, serveSse, type EarlySseResolution, type SseProtocol } from '../shared/sse.ts';
import { recordFailedRequest } from '../shared/telemetry/performance.ts';
import { recordSseOutcome, settle } from '../shared/telemetry/settle.ts';
import { forwardUpstreamHeaders, forwardUpstreamResponse } from '../shared/upstream-response.ts';
import { doneFrame, eventFrame, parseSSEStream, parseTargetStreamFrames, type ParsedTargetStreamFrame, type ProtocolFrame, sseCommentFrame, sseFrame } from '@floway-dev/protocols/common';
import { discardUpstreamResponse, readResponseBody } from '@floway-dev/upstream';

const openaiCompletionsSseProtocol = (
  ctx: GatewayCtx,
  transformFrame: (frame: ProtocolFrame<unknown>) => ProtocolFrame<unknown> | null,
): SseProtocol<ParsedTargetStreamFrame<unknown>> => ({
  encode: parsed => {
    const input = parsed.type === 'done' ? doneFrame() : eventFrame(parsed.data);
    ctx.dump?.frame(input);
    if (input.type === 'done') return { wire: serializeSseFrame(sseFrame('[DONE]')), end: { type: 'completed' } };
    if (isOpenAIErrorPayload(input.event)) return { wire: serializeSseFrame(sseFrame(JSON.stringify(input.event))), end: { type: 'protocol-error' } };
    const output = transformFrame(input);
    return { wire: output?.type === 'event' ? serializeSseFrame(sseFrame(JSON.stringify(output.event))) : null };
  },
  eof: () => ({ type: 'premature-eof', error: new Error('OpenAI Completions stream ended without a [DONE] sentinel.') }),
  failure: error => openaiSseFailure(ctx, error),
});

export const respondOpenAICompletionsSse = (
  { c, ctx, sourceApi, response, performance, identity }: PassthroughResponseStrategyContext,
  transformFrame: (frame: ProtocolFrame<unknown>) => ProtocolFrame<unknown> | null,
  settleUsage: () => TokenUsage | null,
): Response => {
  if (!response.ok) {
    recordFailedRequest(ctx, performance);
    ctx.dump?.error('upstream', identity.upstream);
    return forwardUpstreamResponse(response);
  }
  if (!response.body) {
    ctx.dump?.failed(`${sourceApi} streaming upstream returned no body`);
    recordFailedRequest(ctx, performance);
    forwardUpstreamHeaders(c, response.headers);
    return passthroughApiError(c, 'Upstream returned a streaming response with no body.', 502);
  }

  const events = parseTargetStreamFrames<unknown>(
    parseSSEStream(response.body, { signal: ctx.abortSignal }),
    { protocol: sourceApi },
  );
  return serveSse(c, {
    http: response,
    events,
    keepAlive: sseCommentFrame('keepalive'),
    downstreamAbortController: ctx.downstreamAbortController,
    protocol: openaiCompletionsSseProtocol(ctx, transformFrame),
    settle: outcome => {
      const usage = settleUsage();
      const failed = recordSseOutcome(ctx, outcome, identity, usage);
      settle(ctx, performance, identity, usage, failed);
    },
  });
};

export const respondOpenAICompletionsEarlySse = (
  { c, ctx, sourceApi, open }: PassthroughEarlySseContext,
  transformFrame: (frame: ProtocolFrame<unknown>) => ProtocolFrame<unknown> | null,
  settleUsage: () => TokenUsage | null,
): Promise<Response> => serveEarlySse(c, {
  keepAlive: sseCommentFrame('keepalive'),
  downstreamAbortController: ctx.downstreamAbortController,
  open,
  respondBeforeCommit: ({ http: response, performance, identity }) =>
    respondOpenAICompletionsSse({ c, ctx, sourceApi, response, performance, identity }, transformFrame, settleUsage),
  resolve: async ({ http: response, performance, identity }): Promise<EarlySseResolution<ParsedTargetStreamFrame<unknown>>> => {
    if (!response.ok) {
      recordFailedRequest(ctx, performance);
      ctx.dump?.error('upstream', identity.upstream);
      const body = await readResponseBody(response);
      return {
        type: 'error',
        frames: openaiBufferedErrorSseFrames(ctx, response.status, body, `Upstream returned HTTP ${response.status}.`),
        settle: () => {},
      };
    }
    if (!response.body) {
      ctx.dump?.failed(`${sourceApi} streaming upstream returned no body`);
      recordFailedRequest(ctx, performance);
      return {
        type: 'error',
        frames: openaiBufferedErrorSseFrames(ctx, 502, null, 'Upstream returned a streaming response with no body.'),
        settle: () => {},
      };
    }
    const events = parseTargetStreamFrames<unknown>(
      parseSSEStream(response.body, { signal: ctx.abortSignal }),
      { protocol: sourceApi },
    );
    return {
      type: 'stream',
      events,
      protocol: openaiCompletionsSseProtocol(ctx, transformFrame),
      settle: outcome => {
        const usage = settleUsage();
        const failed = recordSseOutcome(ctx, outcome, identity, usage);
        settle(ctx, performance, identity, usage, failed);
      },
    };
  },
  onOpenError: error => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed(error);
    return { frames: openaiSseFailure(ctx, error), settle: () => {} };
  },
  onCancelledBeforeOpen: result => discardUpstreamResponse(result.http),
  onCancelledDuringOpen: () => {
    recordFailedRequest(ctx, ctx.attempt.telemetry);
    ctx.dump?.failed('Downstream cancelled the SSE response');
  },
});
