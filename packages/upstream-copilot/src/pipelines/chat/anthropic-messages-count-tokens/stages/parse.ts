import { copilotFactsFor } from '../../../common/facts.ts';
import { formatAnthropicMessagesError } from '../../../common/lib/format-errors.ts';
import { ERROR_BODY_BYTES, RESULT_BODY_BYTES } from '../../../common/lib/wire-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Result } from '@floway-dev/pipeline';
import {
  decodeAnthropicMessagesCountTokensResult,
  type AnthropicMessagesCountTokensResult,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';
import { parseJsonBody, parseUpstreamResult, type UpstreamOutcome, type UpstreamResult } from '@floway-dev/upstream';

// Anthropic's `/v1/messages/count_tokens` contract returns `{ input_tokens }`:
// https://docs.anthropic.com/en/api/messages-count-tokens
// Copilot's `/v1/messages/count_tokens` wire response reports `{ total_tokens }`
// instead. Remap `total_tokens` only when `input_tokens` is absent and omit
// `total_tokens` from the normalized payload; an invalid native `input_tokens`
// (such as `null`) is rejected directly.
const decodeCopilotCountTokensResult = (body: unknown): Result<AnthropicMessagesCountTokensResult, Error> => {
  if (!isJsonObject(body) || Object.hasOwn(body, 'input_tokens') || !Object.hasOwn(body, 'total_tokens')) {
    return decodeAnthropicMessagesCountTokensResult(body);
  }
  const { total_tokens: totalTokens, ...rest } = body;
  return decodeAnthropicMessagesCountTokensResult({ ...rest, input_tokens: totalTokens });
};

const space = copilotFactsFor<'anthropicMessagesCountTokens'>();

export const parse = space.defineStage({
  name: 'copilot.anthropicMessagesCountTokens.parse',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const back = await scope.next(facts);
    const { http, outcome } = back;
    if (outcome !== undefined) return { ...back, outcome };
    if (http === null) throw new Error('Copilot anthropicMessagesCountTokens has neither an HTTP response nor an outcome');
    const parsed = await parseUpstreamResult<UpstreamResult<'anthropicMessagesCountTokens'>>(http, scope, (bytes, head) => {
      if (head.status === 204 || head.status === 205) return { ok: true, value: null };
      const body = parseJsonBody(bytes);
      if (!body.ok) return body;
      return decodeCopilotCountTokensResult(body.value);
    }, formatAnthropicMessagesError, {
      maxResultBodyBytes: RESULT_BODY_BYTES,
      maxErrorBodyBytes: ERROR_BODY_BYTES,
    });
    return { ...back, http: parsed.http, outcome: parsed.outcome };
  },
});
