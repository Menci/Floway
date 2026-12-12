import { respondOpenAIChatCompletions, respondOpenAIChatCompletionsEarlySse } from './respond.ts';
import { openaiChatCompletionsServe } from './serve.ts';
import type { AuthedContext } from '../../../middleware/auth.ts';
import { backgroundSchedulerFromContext } from '../../../runtime/background.ts';
import { shouldEarlyRespondStream } from '../../shared/client-settings.ts';
import { createGatewayCtxFromHono, finalizeGatewayResponse, type GatewayCtx } from '../../shared/gateway-ctx.ts';
import { inboundHeaders } from '../../shared/inbound-headers.ts';
import { readRequestBody, takeRequestBody, type RequestBody } from '../../shared/request-body.ts';
import { createNonOpenAIResponsesSourceStore } from '../openai-responses/items/store.ts';
import { createChatGatewayCtxFromHono, type ChatGatewayCtx } from '../shared/gateway-ctx.ts';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { internalErrorResult, toInternalDebugError } from '@floway-dev/upstream';

// Surfaces a pre-stream throw (malformed JSON body, an interceptor crash,
// etc.) as an OpenAI Chat Completions-shaped 502 with the same internal-error
// envelope the in-flow `internal-error` ExecuteResult produces. The caller
// passes its outer `ctx` when one was already constructed (so the dump row
// preserves the model attribution the request-time `requestedModel` stamped,
// and the throwing-candidate telemetry stamped in serve.ts survives onto the
// error row); a fresh ctx is minted only for pre-parse failures where no
// payload was available to read model from.
const respondWithInternalError = async (c: AuthedContext, error: unknown, requestBody: RequestBody, ctx?: GatewayCtx): Promise<Response> => {
  const effectiveCtx = ctx ?? createGatewayCtxFromHono(c, { wantsStream: false, requestBody: takeRequestBody(requestBody), backgroundScheduler: backgroundSchedulerFromContext(c) });
  const result = internalErrorResult(502, toInternalDebugError(error), effectiveCtx.attempt.telemetry);
  const response = await respondOpenAIChatCompletions(c, result, false, false, effectiveCtx);
  return finalizeGatewayResponse(effectiveCtx, response);
};

export const openaiChatCompletionsHttp = {
  generate: async (c: AuthedContext): Promise<Response> => {
    const requestBody = await readRequestBody(c);
    let ctx: ChatGatewayCtx | undefined;
    try {
      const payload = JSON.parse(new TextDecoder().decode(requestBody.bytes)) as OpenAIChatCompletionsPayloadEx;
      const wantsStream = payload.stream === true;
      const nullableField = payload.prompt_cache_options === null
        ? 'prompt_cache_options'
        : payload.user === null
          ? 'user'
          : undefined;
      if (nullableField !== undefined) {
        return c.json({
          error: {
            message: `Invalid '${nullableField}': expected ${nullableField === 'user' ? 'a string' : 'an object'} when present.`,
            type: 'invalid_request_error',
            param: nullableField,
            code: null,
          },
        }, 400);
      }
      // Read the caller's intent BEFORE any interceptor mutates
      // `payload.stream_options.include_usage`. Capturing it here means the
      // downstream renderer never needs to consult per-request Hono context
      // slots — the value lives in this http-entry closure for the duration of
      // the request.
      const includeUsageChunk = payload.stream_options?.include_usage === true;
      const expectedChoices = payload.n ?? undefined;
      ctx = createChatGatewayCtxFromHono(c, { wantsStream, requestBody: takeRequestBody(requestBody), model: payload.model, backgroundScheduler: backgroundSchedulerFromContext(c) }, apiKey => createNonOpenAIResponsesSourceStore(apiKey.id));
      const headers = inboundHeaders(c);
      if (shouldEarlyRespondStream(ctx, 'openaiChatCompletions')) {
        const prepared = await openaiChatCompletionsServe.prepareGenerate({ payload, ctx, headers });
        if (prepared.kind === 'failure') {
          const response = await respondOpenAIChatCompletions(c, prepared.result, true, includeUsageChunk, ctx, expectedChoices);
          return finalizeGatewayResponse(ctx, response);
        }
        return finalizeGatewayResponse(ctx, await respondOpenAIChatCompletionsEarlySse(c, prepared.execute, includeUsageChunk, ctx, expectedChoices));
      }
      const result = await openaiChatCompletionsServe.generate({ payload, ctx, headers });
      const response = await respondOpenAIChatCompletions(c, result, wantsStream, includeUsageChunk, ctx, expectedChoices);
      return finalizeGatewayResponse(ctx, response);
    } catch (error) {
      return await respondWithInternalError(c, error, requestBody, ctx);
    }
  },
};
