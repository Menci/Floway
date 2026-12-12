import { inputErrorResult } from './errors.ts';
import { createOpenAIResponsesHttpStore } from './items/store.ts';
import { respondOpenAIResponses, respondOpenAIResponsesEarlySse, respondOpenAIResponsesFailure } from './respond.ts';
import { PreviousResponseNotFoundError } from './serve-prep.ts';
import { openaiResponsesServe } from './serve.ts';
import type { AuthedContext } from '../../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../../runtime/background.ts';
import { shouldEarlyRespondStream } from '../../shared/client-settings.ts';
import { createGatewayCtxFromHono, finalizeGatewayResponse, type GatewayCtx } from '../../shared/gateway-ctx.ts';
import { inboundHeaders } from '../../shared/inbound-headers.ts';
import { readRequestBody, takeRequestBody, type RequestBody } from '../../shared/request-body.ts';
import { settle } from '../../shared/telemetry/settle.ts';
import { createChatGatewayCtxFromHono, type ChatGatewayCtx } from '../shared/gateway-ctx.ts';
import { jsonResponseInit } from '../shared/respond.ts';
import type { OpenAIResponsesRequestPayloadEx } from '@floway-dev/protocols/openai-responses';
import { canonicalizeOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { internalErrorResult, toInternalDebugError } from '@floway-dev/upstream';

// OpenAI's verbatim previous_response_not_found envelope. Codex compares this
// body byte-for-byte against upstream — see the cross-references on
// `PreviousResponseNotFoundError` in serve-prep.ts.
const previousResponseNotFoundResponse = (id: string): Response =>
  Response.json(
    {
      error: {
        message: `Previous response with id '${id}' not found.`,
        type: 'invalid_request_error',
        param: 'previous_response_id',
        code: 'previous_response_not_found',
      },
    },
    { status: 400 },
  );

// Surfaces a pre-stream throw (malformed JSON body, an interceptor crash,
// etc.) as an OpenAI-Responses-shaped 502 with the same internal-error envelope the
// in-flow `internal-error` ExecuteResult produces. The
// caller passes its outer `ctx` when one was already constructed (so the
// dump row preserves the model attribution the request-time
// `requestedModel` stamped, and the throwing-candidate telemetry stamped
// in serve.ts survives onto the error row); a fresh ctx is minted only
// for pre-parse failures where no payload was available to read model from.
const respondWithInternalError = async (c: AuthedContext, error: unknown, requestBody: RequestBody, ctx?: GatewayCtx): Promise<Response> => {
  const effectiveCtx = ctx ?? createGatewayCtxFromHono(c, { wantsStream: false, requestBody: takeRequestBody(requestBody), backgroundScheduler: backgroundSchedulerFromContext(c) });
  const result = internalErrorResult(502, toInternalDebugError(error), effectiveCtx.attempt.telemetry);
  const response = respondOpenAIResponsesFailure(result, effectiveCtx);
  return finalizeGatewayResponse(effectiveCtx, response);
};

const respondToThrow = async (c: AuthedContext, error: unknown, requestBody: RequestBody, ctx?: GatewayCtx): Promise<Response> => {
  if (error instanceof PreviousResponseNotFoundError) {
    const response = previousResponseNotFoundResponse(error.previousResponseId);
    ctx?.dump?.error('gateway');
    return ctx ? finalizeGatewayResponse(ctx, response) : response;
  }
  return await respondWithInternalError(c, error, requestBody, ctx);
};

const parsePayload = (requestBody: RequestBody) =>
  canonicalizeOpenAIResponsesPayload(JSON.parse(new TextDecoder().decode(requestBody.bytes)) as OpenAIResponsesRequestPayloadEx);

export const openaiResponsesHttp = {
  generate: async (c: AuthedContext): Promise<Response> => {
    const requestBody = await readRequestBody(c);
    let ctx: ChatGatewayCtx | undefined;
    try {
      const payload = parsePayload(requestBody);
      if (!('input' in payload)) {
        const errorCtx = createGatewayCtxFromHono(c, { wantsStream: false, requestBody: takeRequestBody(requestBody), backgroundScheduler: backgroundSchedulerFromContext(c) });
        return finalizeGatewayResponse(errorCtx, respondOpenAIResponsesFailure(inputErrorResult(payload.error), errorCtx));
      }
      const wantsStream = payload.stream === true;
      ctx = createChatGatewayCtxFromHono(c, { wantsStream, requestBody: takeRequestBody(requestBody), model: payload.model, backgroundScheduler: backgroundSchedulerFromContext(c) }, (apiKey, requestStartedAt, clientSettings) => createOpenAIResponsesHttpStore({ id: apiKey.id, openaiResponsesRetentionSeconds: clientSettings.openaiResponsesRetentionSeconds.value }, requestStartedAt, payload.store ?? undefined));
      const headers = inboundHeaders(c);
      if (shouldEarlyRespondStream(ctx, 'openaiResponses')) {
        const prepared = await openaiResponsesServe.prepareGenerate({ payload, ctx, headers });
        if (prepared.kind === 'failure') {
          const response = await respondOpenAIResponses(c, prepared.result, true, ctx, payload);
          return finalizeGatewayResponse(ctx, response);
        }
        return finalizeGatewayResponse(ctx, await respondOpenAIResponsesEarlySse(c, prepared.execute, ctx, payload));
      }
      const result = await openaiResponsesServe.generate({ payload, ctx, headers });
      const response = await respondOpenAIResponses(c, result, wantsStream, ctx, payload);
      return finalizeGatewayResponse(ctx, response);
    } catch (error) {
      return await respondToThrow(c, error, requestBody, ctx);
    }
  },

  compact: async (c: AuthedContext): Promise<Response> => {
    const requestBody = await readRequestBody(c);
    let ctx: ChatGatewayCtx | undefined;
    try {
      const payload = parsePayload(requestBody);
      if (!('input' in payload)) {
        const errorCtx = createGatewayCtxFromHono(c, { wantsStream: false, requestBody: takeRequestBody(requestBody), backgroundScheduler: backgroundSchedulerFromContext(c) });
        return finalizeGatewayResponse(errorCtx, respondOpenAIResponsesFailure(inputErrorResult(payload.error), errorCtx));
      }
      ctx = createChatGatewayCtxFromHono(c, { wantsStream: false, requestBody: takeRequestBody(requestBody), model: payload.model, backgroundScheduler: backgroundSchedulerFromContext(c) }, (apiKey, requestStartedAt, clientSettings) => createOpenAIResponsesHttpStore({ id: apiKey.id, openaiResponsesRetentionSeconds: clientSettings.openaiResponsesRetentionSeconds.value }, requestStartedAt, payload.store ?? undefined));
      const result = await openaiResponsesServe.compact({ payload, ctx, headers: inboundHeaders(c) });
      if (result.type === 'result') {
        // Compact drains the upstream stream into a single compaction
        // resource with no per-token stamps; recordPerformance therefore
        // lands in the neutral bucket (request counted, no TTFT/TPOT sample).
        // `status` is not a `CompactResource` key — it survives the spread
        // from the upstream turn — and it is authoritative for failure: a
        // compact that surfaced as `response.failed` must be recorded as such
        // so it shows up in the error column instead of masquerading as a
        // success.
        const failed = result.result.status === 'failed';
        if (failed) {
          ctx.dump?.failed('compact envelope status=failed');
        } else {
          ctx.dump?.success(result.modelIdentity, result.usage);
        }
        settle(
          ctx,
          result.performance,
          result.modelIdentity,
          result.usage,
          failed,
        );
        const compactResponse = Response.json(result.result, jsonResponseInit(result.http));
        return finalizeGatewayResponse(ctx, compactResponse);
      }
      const response = await respondOpenAIResponses(c, result, false, ctx, payload);
      return finalizeGatewayResponse(ctx, response);
    } catch (error) {
      return await respondToThrow(c, error, requestBody, ctx);
    }
  },
};
