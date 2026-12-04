import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import { decisionAttempt, type DecisionAttemptResult } from './attempt.ts';
import type { TokenUsage } from '../../repo/types.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { createGatewayCtxFromHono, finalizeGatewayResponse } from '../shared/gateway-ctx.ts';
import { iterateCandidates } from '../shared/iterate-candidates.ts';
import { readRequestBody, takeRequestBody } from '../shared/request-body.ts';
import { recordFailedRequest } from '../shared/telemetry/performance.ts';
import { settle } from '../shared/telemetry/settle.ts';
import { tokenUsage } from '../shared/telemetry/usage.ts';
import { forwardUpstreamResponse } from '../shared/upstream-response.ts';
import { enumerateModelCandidates } from '../upstreams/resolution.ts';
import { parseJSONWithRawNumbers, splitInclusiveInputTokens, type DecisionProtocol } from '@floway-dev/protocols/common';
import { parseDecisionRequest, parseDecisionResponse, parseDecisionUsage, renderDecisionResponse, type DecisionUsage, type ParsedDecisionRequest } from '@floway-dev/protocols/decision';
import { toInternalDebugError } from '@floway-dev/upstream';

const apiError = (c: Context, message: string, status: ContentfulStatusCode): Response =>
  c.json({ error: { message, type: 'api_error' } }, status);

// Raw-number parsing keeps a caller's own digits — a same-dialect forward
// re-emits `raw` verbatim, so parsing to a number first would rewrite them.
const parseJson = (bytes: Uint8Array): unknown => {
  try {
    return parseJSONWithRawNumbers(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Decision request body must be valid JSON');
  }
};

// Decision models bill disjoint input and prompt-caching tokens; output tokens
// carry no charge and are omitted from the settled TokenUsage.
const decisionTokenUsage = (usage: DecisionUsage | undefined): TokenUsage | null => {
  if (usage?.inputTokens === undefined) return null;
  const { input, cacheRead, cacheWrite } = splitInclusiveInputTokens(
    usage.inputTokens,
    usage.cachedTokens,
    usage.cacheWriteTokens,
  );
  return tokenUsage({
    input,
    input_cache_read: cacheRead,
    input_cache_write: cacheWrite,
  });
};

const unsupportedMessage = (model: string): string => `Model ${model} does not support decision.`;

export const decision = (sourceProtocol: DecisionProtocol) => async (c: Context): Promise<Response> => {
  const requestBody = await readRequestBody(c);
  let parsedRequest: ParsedDecisionRequest;
  try {
    parsedRequest = parseDecisionRequest(sourceProtocol, parseJson(requestBody.bytes));
  } catch (error) {
    const ctx = createGatewayCtxFromHono(c, {
      wantsStream: false,
      requestBody: takeRequestBody(requestBody),
      backgroundScheduler: backgroundSchedulerFromContext(c),
    });
    ctx.dump?.error('gateway');
    return finalizeGatewayResponse(ctx, apiError(c, error instanceof Error ? error.message : String(error), 400));
  }

  const { model, request } = parsedRequest;
  const ctx = createGatewayCtxFromHono(c, {
    wantsStream: false,
    model,
    requestBody: takeRequestBody(requestBody),
    backgroundScheduler: backgroundSchedulerFromContext(c),
  });

  let terminal: DecisionAttemptResult | undefined;
  let billedUsage: TokenUsage | null = null;
  let usageSettled = false;
  try {
    const { candidates, sawModel } = await enumerateModelCandidates({
      subject: ctx.user,
      upstreamIds: ctx.upstreamIds,
      randomizeUpstreams: ctx.randomizeUpstreams,
      model,
      kind: 'decision',
      runtimeLocation: ctx.runtimeLocation,
    });
    if (candidates.length === 0) {
      ctx.dump?.error('gateway');
      const message = sawModel
        ? unsupportedMessage(model)
        : `Model ${model} is not available on any configured upstream.`;
      return finalizeGatewayResponse(ctx, apiError(c, message, sawModel ? 400 : 404));
    }

    const routable = candidates.flatMap(candidate =>
      candidate.model.endpoints.decision === undefined || candidate.model.decisionTarget === undefined
        ? []
        : [{ candidate, target: candidate.model.decisionTarget }]);
    if (routable.length === 0) {
      ctx.dump?.error('gateway');
      return finalizeGatewayResponse(ctx, apiError(c, unsupportedMessage(model), 400));
    }
    terminal = await iterateCandidates(
      routable.map(({ candidate }) => candidate),
      'decision',
      ctx,
      'decision',
      candidate => decisionAttempt(c, ctx, candidate, request),
    );

    if (!terminal.http.ok) {
      ctx.dump?.error('upstream', terminal.identity.upstream);
      settle(ctx, terminal.performance, terminal.identity, null, true);
      usageSettled = true;
      return finalizeGatewayResponse(ctx, forwardUpstreamResponse(terminal.http));
    }

    const sameProtocol = sourceProtocol === terminal.target.protocol;
    let upstreamBody: Record<string, unknown>;
    try {
      // Raw-number parsing keeps each probability's source token, so a
      // cross-dialect render writes the digits back unchanged.
      upstreamBody = parseJSONWithRawNumbers(await terminal.http.clone().text()) as Record<string, unknown>;
    } catch (error) {
      // A cross-dialect client cannot read the upstream's own body, so a
      // translation failure must surface instead of being forwarded as success.
      if (!sameProtocol) throw error;
      console.warn(
        `decision: failed to parse 2xx upstream body for ${model}; usage row will be request-only`,
        error instanceof Error ? error.message : String(error),
      );
      ctx.dump?.success(terminal.identity, null);
      settle(ctx, terminal.performance, terminal.identity, null, false);
      usageSettled = true;
      return finalizeGatewayResponse(ctx, forwardUpstreamResponse(terminal.http));
    }
    billedUsage = decisionTokenUsage(parseDecisionUsage(upstreamBody));
    if (sameProtocol) {
      ctx.dump?.success(terminal.identity, billedUsage);
      settle(ctx, terminal.performance, terminal.identity, billedUsage, false);
      usageSettled = true;
      return finalizeGatewayResponse(ctx, forwardUpstreamResponse(terminal.http));
    }
    const canonical = parseDecisionResponse(terminal.target.protocol, upstreamBody);
    const rendered = renderDecisionResponse(sourceProtocol, canonical);
    ctx.dump?.success(terminal.identity, billedUsage);
    settle(ctx, terminal.performance, terminal.identity, billedUsage, false);
    usageSettled = true;
    return finalizeGatewayResponse(ctx, forwardUpstreamResponse(terminal.http, { body: JSON.stringify(rendered) }));
  } catch (error) {
    if (terminal !== undefined && !usageSettled) {
      settle(ctx, terminal.performance, terminal.identity, billedUsage, true);
    } else if (terminal === undefined) {
      recordFailedRequest(ctx, ctx.attempt.telemetry);
    }
    ctx.dump?.failed(error);
    return finalizeGatewayResponse(ctx, c.json({ error: toInternalDebugError(error) }, 502));
  }
};
