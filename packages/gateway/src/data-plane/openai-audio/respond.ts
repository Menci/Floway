import { measureOpenAIAudioTranscriptionUsage } from './usage.ts';
import type { PassthroughServeApiName } from '../shared/api-names.ts';
import type { GatewayCtx } from '../shared/gateway-ctx.ts';
import { isOpenAIErrorPayload, openaiBufferedErrorSseFrames, openaiSseFailure } from '../shared/openai-errors.ts';
import { passthroughApiError } from '../shared/passthrough-serve.ts';
import type { PassthroughEarlySseContext, PassthroughResponseStrategyContext } from '../shared/passthrough-serve.ts';
import { serializeSseFrame, serveEarlySse, serveSse, type EarlySseResolution, type SseProtocol } from '../shared/sse.ts';
import { recordFailedRequest } from '../shared/telemetry/performance.ts';
import { recordSseOutcome, settleUsageMeasurement } from '../shared/telemetry/settle.ts';
import { requestOnlyUsageMeasurement, type UsageMeasurement } from '../shared/telemetry/usage.ts';
import { forwardUpstreamHeaders, forwardUpstreamResponse } from '../shared/upstream-response.ts';
import { eventFrame, isEventStreamMediaType, isJsonMediaType, parseSSEStream, sseCommentFrame, sseFrame, type SseReadableFrame } from '@floway-dev/protocols/common';
import { isOpenAIAudioTranscriptionDoneEvent } from '@floway-dev/protocols/openai-audio';
import { discardUpstreamResponse, readResponseBody } from '@floway-dev/upstream';

const respondNonStreaming = async ({ ctx, sourceApi, response, performance, identity }: PassthroughResponseStrategyContext): Promise<Response> => {
  let measurement = requestOnlyUsageMeasurement();
  if (isJsonMediaType(response.headers.get('content-type'))) {
    let parsed: unknown;
    try {
      parsed = await response.clone().json();
    } catch (error) {
      console.warn(
        `audio-transcription: failed to parse 2xx upstream body for ${sourceApi}; usage row will be request-only`,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (parsed !== undefined) {
      measurement = measureOpenAIAudioTranscriptionUsage(parsed, sourceApi);
    }
  }
  ctx.dump?.success(identity, measurement.dumpTokenUsage);
  settleUsageMeasurement(ctx, performance, identity, measurement, false);
  return forwardUpstreamResponse(response, { defaultContentType: null });
};

const createAudioTranscriptionSseProtocol = (
  ctx: GatewayCtx,
  sourceApi: PassthroughServeApiName,
  onMeasurement: (measurement: UsageMeasurement) => void,
): SseProtocol<SseReadableFrame> => ({
  encode: frame => {
    let event: unknown;
    try {
      event = JSON.parse(frame.data);
    } catch (error) {
      throw new Error(`Malformed upstream ${sourceApi} SSE JSON: ${frame.data}`, { cause: error });
    }
    const wire = serializeSseFrame(frame);
    ctx.dump?.frame(eventFrame(event));
    if (isOpenAIErrorPayload(event)) return { wire, end: { type: 'protocol-error' } };
    if (!isOpenAIAudioTranscriptionDoneEvent(event)) return { wire };
    onMeasurement(measureOpenAIAudioTranscriptionUsage(event, sourceApi));
    return { wire, end: { type: 'completed' } };
  },
  eof: () => ({ type: 'premature-eof', error: new Error('OpenAI Transcriptions stream ended without a transcript.text.done event.') }),
  failure: error => openaiSseFailure(ctx, error),
});

const respondStreaming = ({ c, ctx, sourceApi, response, performance, identity }: PassthroughResponseStrategyContext): Response => {
  const upstreamBody = response.body;
  if (!upstreamBody) {
    ctx.dump?.failed(`${sourceApi} streaming upstream returned no body`);
    settleUsageMeasurement(ctx, performance, identity, requestOnlyUsageMeasurement(), true);
    forwardUpstreamHeaders(c, response.headers);
    return passthroughApiError(c, 'Upstream returned a streaming response with no body.', 502);
  }
  let measurement = requestOnlyUsageMeasurement();
  forwardUpstreamHeaders(c, response.headers);
  return serveSse(c, {
    events: parseSSEStream(upstreamBody, { signal: ctx.abortSignal }),
    keepAlive: sseCommentFrame('keepalive'),
    downstreamAbortController: ctx.downstreamAbortController,
    protocol: createAudioTranscriptionSseProtocol(ctx, sourceApi, next => { measurement = next; }),
    settle: outcome => {
      const failed = recordSseOutcome(ctx, outcome, identity, measurement.dumpTokenUsage);
      settleUsageMeasurement(ctx, performance, identity, measurement, failed);
    },
  });
};

export const respondOpenAIAudioTranscription = async (context: PassthroughResponseStrategyContext): Promise<Response> => {
  const { ctx, response, performance, identity } = context;
  if (!response.ok) {
    settleUsageMeasurement(ctx, performance, identity, requestOnlyUsageMeasurement(), true);
    ctx.dump?.error('upstream', identity.upstream);
    return forwardUpstreamResponse(response, { defaultContentType: null });
  }
  return isEventStreamMediaType(response.headers.get('content-type'))
    ? respondStreaming(context)
    : await respondNonStreaming(context);
};

export const respondOpenAIAudioTranscriptionEarlySse = (
  { c, ctx, sourceApi, open }: PassthroughEarlySseContext,
): Promise<Response> => serveEarlySse(c, {
  keepAlive: sseCommentFrame('keepalive'),
  downstreamAbortController: ctx.downstreamAbortController,
  open,
  respondBeforeCommit: ({ http: response, performance, identity }) =>
    respondOpenAIAudioTranscription({ c, ctx, sourceApi, response, performance, identity }),
  resolve: async ({ http: response, performance, identity }): Promise<EarlySseResolution<SseReadableFrame>> => {
    if (!response.ok) {
      settleUsageMeasurement(ctx, performance, identity, requestOnlyUsageMeasurement(), true);
      ctx.dump?.error('upstream', identity.upstream);
      const body = await readResponseBody(response);
      return {
        type: 'error',
        frames: openaiBufferedErrorSseFrames(ctx, response.status, body, `Upstream returned HTTP ${response.status}.`),
        settle: () => {},
      };
    }
    if (!isEventStreamMediaType(response.headers.get('content-type'))) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch (error) {
        settleUsageMeasurement(ctx, performance, identity, requestOnlyUsageMeasurement(), true);
        ctx.dump?.failed(error);
        return { type: 'error', frames: openaiSseFailure(ctx, error), settle: () => {} };
      }
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { text?: unknown }).text === 'string') {
        const doneEvent = {
          type: 'transcript.text.done',
          text: (parsed as { text: string }).text,
          ...('usage' in parsed && parsed.usage !== undefined ? { usage: parsed.usage } : {}),
        };
        const measurement = measureOpenAIAudioTranscriptionUsage(parsed, sourceApi);
        return {
          type: 'stream',
          events: (async function* () {
            yield sseFrame(JSON.stringify(doneEvent), 'transcript.text.done');
          })(),
          protocol: createAudioTranscriptionSseProtocol(ctx, sourceApi, () => {}),
          settle: outcome => {
            const failed = recordSseOutcome(ctx, outcome, identity, measurement.dumpTokenUsage);
            settleUsageMeasurement(ctx, performance, identity, measurement, failed);
          },
        };
      }
      settleUsageMeasurement(ctx, performance, identity, requestOnlyUsageMeasurement(), true);
      ctx.dump?.failed(`${sourceApi} streaming upstream returned non-SSE response`);
      return {
        type: 'error',
        frames: openaiBufferedErrorSseFrames(ctx, 502, null, 'Upstream returned a non-streaming response for a streaming transcription request.'),
        settle: () => {},
      };
    }
    const upstreamBody = response.body;
    if (!upstreamBody) {
      ctx.dump?.failed(`${sourceApi} streaming upstream returned no body`);
      settleUsageMeasurement(ctx, performance, identity, requestOnlyUsageMeasurement(), true);
      return {
        type: 'error',
        frames: openaiBufferedErrorSseFrames(ctx, 502, null, 'Upstream returned a streaming response with no body.'),
        settle: () => {},
      };
    }
    let measurement = requestOnlyUsageMeasurement();
    return {
      type: 'stream',
      events: parseSSEStream(upstreamBody, { signal: ctx.abortSignal }),
      protocol: createAudioTranscriptionSseProtocol(ctx, sourceApi, next => { measurement = next; }),
      settle: outcome => {
        const failed = recordSseOutcome(ctx, outcome, identity, measurement.dumpTokenUsage);
        settleUsageMeasurement(ctx, performance, identity, measurement, failed);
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
