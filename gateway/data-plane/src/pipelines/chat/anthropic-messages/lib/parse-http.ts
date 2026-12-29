import { anthropicMessagesErrorBody } from './errors.ts';
import { isJsonObject, type TextValue } from '@floway-dev/json-shared';
import {
  deleteHeader,
  getHeaders,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  type AnthropicMessagesPayload,
  parseAnthropicBetaHeader,
} from '@floway-dev/protocols/anthropic-messages';
import { type InboundHttpRequestBody } from '@floway-dev/protocols/common';

// Reject `anthropic_beta` / `betas` in the body; the Anthropic Messages protocol
// carries them via the `anthropic-beta` HTTP header.
const bodyBetaRejection = (record: Record<string, unknown>): Record<string, unknown> | null => {
  const param = Object.hasOwn(record, 'anthropic_beta')
    ? 'anthropic_beta'
    : Object.hasOwn(record, 'betas')
      ? 'betas'
      : null;
  if (param === null) return null;
  return {
    error: {
      message: `${param} in the Anthropic Messages request body is not supported; send Anthropic beta flags with the anthropic-beta HTTP header.`,
      type: 'invalid_request_error',
      param,
    },
  };
};

export const parseAnthropicMessagesHttpBody = (
  rawBody: InboundHttpRequestBody,
  headers: HttpHeaders,
) => {
  if (rawBody.kind !== 'json') {
    return {
      ok: false as const,
      status: 400,
      body: anthropicMessagesErrorBody('invalid_request_error', 'Request body must be valid JSON.'),
    };
  }

  const parsed = rawBody.value;
  if (!isJsonObject(parsed)) {
    return {
      ok: false as const,
      status: 400,
      body: anthropicMessagesErrorBody('invalid_request_error', 'Request body must be a JSON object.'),
    };
  }

  const betaRejected = bodyBetaRejection(parsed);
  if (betaRejected !== null) {
    return { ok: false as const, status: 400, body: betaRejected };
  }

  if (typeof parsed.model !== 'string' || parsed.model.length === 0) {
    return {
      ok: false as const,
      status: 400,
      body: anthropicMessagesErrorBody('invalid_request_error', 'Request body must include a model string.'),
    };
  }

  const { model: modelId, ...bodyWithoutModel } = parsed;
  const rawBetas = getHeaders(headers, 'anthropic-beta');
  const anthropicBeta = parseAnthropicBetaHeader(
    rawBetas.length === 0 ? null : rawBetas.join(','),
  );
  const payload = bodyWithoutModel as unknown as AnthropicMessagesPayload<TextValue>;

  return {
    ok: true as const,
    modelId,
    stream: payload.stream === true,
    headers: deleteHeader(headers, 'anthropic-beta'),
    payload,
    anthropicBeta,
  };
};
